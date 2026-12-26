package update

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func TestDownloadRedirectsAndBounds(t *testing.T) {
	ctx := context.Background()
	s := testService(t)
	official := downloadPrefix + "v2.5.0/agy-cmd-v2.5.0.zip"
	for _, bad := range []string{"http://github.com/a", "https://github.com:3000/", "https://x@github.com/", "https://example.invalid/path", "https://github.com.invalid/", "file:///etc/hosts"} {
		hits := 0
		s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			hits++
			res := reply(302, "")
			res.Header.Set("Location", bad)
			return res, nil
		})
		if _, err := s.get(ctx, official, archiveRequest); Reason(err) != "redirect" || hits != 1 {
			t.Errorf("%q: err=%v requests=%d", bad, err, hits)
		}
		if _, err := s.get(ctx, bad, archiveRequest); Reason(err) != "redirect" || hits != 1 {
			t.Errorf("invalid initial url %q", bad)
		}
	}
	calls := 0
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		res := reply(307, "")
		res.Header.Set("Location", "/relative")
		return res, nil
	})
	if _, err := s.get(ctx, official, archiveRequest); Reason(err) != "redirect" || calls != 5 {
		t.Fatal("redirect cap", err, calls)
	}
	for _, declared := range []bool{true, false} {
		s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			res := reply(200, strings.Repeat("x", 65537))
			if !declared {
				res.ContentLength = -1
			}
			return res, nil
		})
		if _, err := s.get(ctx, rawManifest, manifestRequest); Reason(err) != "invalidRelease" {
			t.Fatal(err)
		}
	}
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		res := reply(200, "")
		res.ContentLength = (16 << 20) + 1
		return res, nil
	})
	if _, err := s.get(ctx, official, archiveRequest); Reason(err) != "size" {
		t.Fatal(err)
	}
}

func TestDownloadMirrorFallbackAndIntegrity(t *testing.T) {
	ctx := context.Background()
	s := testService(t)
	a := Asset{AssetURL: downloadPrefix + "v2.5.0/agy-cmd-v2.5.0.zip", AssetSHA256: digest([]byte("ok"))}
	var urls []string
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		urls = append(urls, r.URL.String())
		if r.URL.String() == a.AssetURL {
			return reply(200, "ok"), nil
		}
		return reply(200, "wrong"), nil
	})
	data, err := s.download(ctx, a, "cn")
	if err != nil || string(data) != "ok" || len(urls) != 3 || urls[0] != mirror1+a.AssetURL || urls[1] != mirror2+a.AssetURL {
		t.Fatal(data, err, urls)
	}
	urls = nil
	if _, err := s.download(ctx, a, "official"); err != nil || len(urls) != 1 {
		t.Fatal(err, urls)
	}
	a.AssetSHA256 = strings.Repeat("0", 64)
	if _, err := s.download(ctx, a, "official"); Reason(err) != "integrity" {
		t.Fatal(err)
	}
}
