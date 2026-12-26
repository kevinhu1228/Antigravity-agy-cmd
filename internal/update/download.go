package update

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const maxDownload = 16 << 20

type requestKind int

const (
	manifestRequest requestKind = iota
	apiRequest
	archiveRequest
	checksumRequest
	installerRequest
)

type response struct {
	code    int
	headers http.Header
	data    []byte
}

func (r response) ok() bool { return r.code >= 200 && r.code < 300 }

func approved(u *url.URL, kind requestKind) bool {
	if u == nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || u.Opaque != "" {
		return false
	}
	if kind == apiRequest {
		return u.String() == latestAPI
	}
	if kind == checksumRequest || kind == installerRequest {
		switch strings.ToLower(u.Hostname()) {
		case "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com":
			return true
		}
		return false
	}
	switch strings.ToLower(u.Hostname()) {
	case "cdn.jsdelivr.net", "raw.githubusercontent.com", "ghfast.top", "gh-proxy.com", "github.com", "objects.githubusercontent.com":
		return true
	case "api.github.com", "codeload.github.com", "release-assets.githubusercontent.com":
		return kind == archiveRequest
	}
	return false
}

// Validate every target before the transport sees it. The timeout and byte
// ceiling apply to the whole request including redirects and a streamed body.
func (s *Service) get(ctx context.Context, address string, kind requestKind) (response, error) {
	timeout, limit := 5*time.Second, 64<<10
	accept, failure, tooBig := "application/json", "network", "invalidRelease"
	switch kind {
	case checksumRequest:
		timeout, limit = 30*time.Second, maxChecksums
		accept, failure, tooBig = "text/plain", "download", "size"
	case archiveRequest, installerRequest:
		timeout, limit = 30*time.Second, maxDownload
		accept, failure, tooBig = "application/octet-stream", "download", "size"
	case apiRequest:
		accept, limit = "application/vnd.github+json", 8<<20
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil || !approved(req.URL, kind) {
		return response{}, problem("redirect")
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", "agy-cmd")
	client := http.Client{
		Transport: s.transport,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if kind == apiRequest || len(via) > 4 || !approved(next.URL, kind) {
				return problem("redirect")
			}
			return nil
		},
	}
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
			return response{}, problem("timeout")
		}
		if Reason(err) == "redirect" {
			return response{}, problem("redirect")
		}
		return response{}, problem(failure)
	}
	defer res.Body.Close()
	result := response{code: res.StatusCode, headers: res.Header}
	if !result.ok() && kind != apiRequest {
		return result, nil
	}
	if res.ContentLength > int64(limit) {
		return response{}, problem(tooBig)
	}
	result.data, err = io.ReadAll(io.LimitReader(res.Body, int64(limit)+1))
	if ctx.Err() != nil {
		return response{}, problem("timeout")
	}
	if err != nil {
		return response{}, problem(failure)
	}
	if len(result.data) > limit {
		return response{}, problem(tooBig)
	}
	return result, nil
}

func verifyDigest(data []byte, hash string) error {
	expected, err := hex.DecodeString(hash)
	actual := sha256.Sum256(data)
	if err != nil || subtle.ConstantTimeCompare(actual[:], expected) != 1 {
		return problem("integrity")
	}
	return nil
}

func (s *Service) verifiedArchive(ctx context.Context, address, hash string, kind requestKind) ([]byte, error) {
	res, err := s.get(ctx, address, kind)
	if err != nil {
		return nil, err
	}
	if !res.ok() {
		return nil, problem("download")
	}
	if err := verifyDigest(res.data, hash); err != nil {
		return nil, err
	}
	return res.data, nil
}

func (s *Service) download(ctx context.Context, a Asset, source string) ([]byte, error) {
	if !ValidAsset(a) {
		return nil, problem("noVerifiedAsset")
	}
	u := a.AssetURL
	addresses := []string{u, mirror1 + u, mirror2 + u}
	if source == "cn" {
		addresses = []string{mirror1 + u, mirror2 + u, u}
	}
	var last error
	for _, address := range addresses {
		if ctx.Err() != nil {
			return nil, problem("timeout")
		}
		data, err := s.verifiedArchive(ctx, address, a.AssetSHA256, archiveRequest)
		if err == nil {
			return data, nil
		}
		last = err
	}
	return nil, last
}
