package update

import (
	"crypto/ed25519"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestCombinedManifestPinsVersionPlatformAndSignature(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	legacy := New(t.TempDir())
	client := New(t.TempDir())
	client.native = true
	client.keys = map[string]ed25519.PublicKey{"fixture": pub}
	legacy.keys = client.keys
	makeEntry := func(version, platform, code string) map[string]any {
		var entry map[string]any
		if err := json.Unmarshal(signedFixture(t, key, version, strings.Repeat(code, 64), "agy-cmd-v"+version+platform+".zip"), &entry); err != nil {
			t.Fatal(err)
		}
		return entry
	}
	root := makeEntry("3.0.0", "", "b")
	entry := makeEntry("3.0.0", "-"+platformID, "a")
	targets := map[string]any{platformID: entry}
	root["platforms"] = targets
	doc := toJSON(t, root)
	if v, ok := legacy.staticRelease(doc); !ok || v.AssetSHA256 != root["assetSha256"] {
		t.Fatal("lost portable compatibility", v)
	}
	v, ok := client.staticRelease(doc)
	v.Status = "update"
	if !ok || v.AssetSHA256 != entry["assetSha256"] || client.Eligible(v, "2.18.4", "") != "majorUpgrade" || client.Eligible(v, "3.0.0", "") != "notUpdate" {
		t.Fatal("missing target, incorrect asset or automatic major update", v)
	}
	if client.candidates("official")[0] != rawManifest || client.candidates("cn")[0] != mirrorManifest {
		t.Fatal("both channels must check the shared manifest")
	}
	for _, invalid := range []any{nil, root["assetName"], makeEntry("3.0.1", "-"+platformID, "c"), makeEntry("3.0.0", "-other", "a")} {
		targets[platformID] = invalid
		if _, ok := client.staticRelease(toJSON(t, root)); ok {
			t.Fatal("accepted missing, stale or wrong platform", invalid)
		}
	}
	targets[platformID] = entry
	entry["assetSha256"] = strings.Repeat("0", 64)
	if _, ok := client.staticRelease(toJSON(t, root)); ok {
		t.Fatal("accepted bad child signature")
	}
	targets[platformID] = makeEntry("3.0.0", "-"+platformID, "a")
	root["assetSha256"] = strings.Repeat("0", 64)
	if _, ok := client.staticRelease(toJSON(t, root)); ok {
		t.Fatal("accepted bad root signature")
	}
}

// During a release, also consume the exact pipeline output with the production pin.
func TestLocalReleaseSignatures(t *testing.T) {
	var doc []byte
	var err error
	if file := os.Getenv("AGY_CMD_TEST_RELEASE_MANIFEST"); file != "" {
		doc, err = os.ReadFile(file)
	} else {
		doc = read(t, repoRoot, "latest.json")
	}
	if err != nil {
		t.Fatal(err)
	}
	client := New(t.TempDir())
	if _, ok := client.staticRelease(doc); !ok {
		t.Fatal("invalid portable signature")
	}
	var index struct{ Platforms map[string]json.RawMessage }
	if err := json.Unmarshal(doc, &index); err != nil {
		t.Fatal(err)
	}
	if len(index.Platforms) > 0 || os.Getenv("AGY_CMD_TEST_RELEASE_MANIFEST") != "" {
		client.native = true
		if _, ok := client.staticRelease(doc); !ok || len(index.Platforms) != 6 {
			t.Fatal("missing or invalid platform signature")
		}
	}
}
