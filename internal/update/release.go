// Package update owns release discovery, authentication and the shared local/online
// installation transaction. It does not read user settings or start timers.
package update

import (
	"bytes"
	"cmp"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

const (
	repo           = "zou172866/Antigravity-agy-cmd"
	releases       = "https://github.com/" + repo + "/releases"
	downloadPrefix = releases + "/download/"
	signingID      = "agy-cmd-release-2026-01"
	signingSPKI    = "MCowBQYDK2VwAyEACVx9rOiRW6Ub46VnWjAM3bodOMviaRfi4Up3zwmHNFM="
)

type version struct {
	text string
	core [3]string
	pre  []string
}

// Keep the updater off the hook startup path. Versions can have components
// larger than a machine integer, so compare normalized digit strings directly.
var semver = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
})

func numeric(s string) bool {
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return s != ""
}

func parseVersion(s string) version {
	parts := semver().FindStringSubmatch(strings.TrimSpace(s))
	if parts == nil {
		return version{}
	}
	v := version{text: strings.TrimPrefix(parts[0], "v"), core: [3]string(parts[1:4])}
	if parts[4] != "" {
		v.pre = strings.Split(parts[4], ".")
		for _, p := range v.pre {
			if len(p) > 1 && p[0] == '0' && numeric(p) {
				return version{}
			}
		}
	}
	return v
}

// NormalizeVersion returns a SemVer without its v prefix, or "" on invalid input.
func NormalizeVersion(s string) string { return parseVersion(s).text }

func compare(a, b version) int {
	digits := func(x, y string) int { return cmp.Or(cmp.Compare(len(x), len(y)), strings.Compare(x, y)) }
	for i, x := range a.core {
		if c := digits(x, b.core[i]); c != 0 {
			return c
		}
	}
	if len(a.pre) == 0 || len(b.pre) == 0 {
		return cmp.Compare(len(b.pre), len(a.pre))
	}
	for i := 0; i < min(len(a.pre), len(b.pre)); i++ {
		x, y := a.pre[i], b.pre[i]
		if x == y {
			continue
		}
		xn, yn := numeric(x), numeric(y)
		switch {
		case xn && yn:
			return digits(x, y)
		case xn:
			return -1
		case yn:
			return 1
		default:
			return strings.Compare(x, y)
		}
	}
	return cmp.Compare(len(a.pre), len(b.pre))
}

func decode(raw []byte, dst any) error {
	return json.Unmarshal(bytes.TrimPrefix(raw, []byte("\ufeff")), dst)
}

// LocalVersion uses the same display/check fallback as the Node panel.
// Installation validates plugin.json itself, never the fallback.
func LocalVersion(root string) string {
	if root == "" {
		return ""
	}
	for _, name := range []string{"plugin.json", "package.json"} {
		raw, err := os.ReadFile(filepath.Join(root, name))
		var info struct{ Version string }
		if err == nil && decode(raw, &info) == nil {
			if v := NormalizeVersion(info.Version); v != "" {
				return v
			}
		}
	}
	return ""
}

type Asset struct {
	AssetName   string `json:"assetName,omitempty"`
	AssetURL    string `json:"assetUrl,omitempty"`
	AssetSHA256 string `json:"assetSha256,omitempty"`
}

type Signature struct {
	Alg   string `json:"alg"`
	KeyID string `json:"keyId"`
	Value string `json:"value"`
}

type Release struct {
	Asset
	OK               bool       `json:"ok"`
	Status           string     `json:"status"`
	CurrentVersion   string     `json:"currentVersion"`
	LatestVersion    string     `json:"latestVersion,omitempty"`
	ReleaseTag       string     `json:"releaseTag,omitempty"`
	ReleaseURL       string     `json:"releaseUrl,omitempty"`
	PublishedAt      string     `json:"publishedAt,omitempty"`
	AssetFormat      string     `json:"assetFormat,omitempty"`
	SignatureKeyID   string     `json:"signatureKeyId,omitempty"`
	Signature        *Signature `json:"signature,omitempty"`
	ManifestVerified *bool      `json:"manifestVerified,omitempty"`
	Reason           string     `json:"reason,omitempty"`
	HTTPStatus       int        `json:"httpStatus,omitempty"`
	RetryAt          int64      `json:"retryAt,omitempty"`
}

var assetPath = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9.+-]*/([a-z0-9][a-z0-9._+-]*\.zip)$`)
})

func validDigest(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// ValidAsset validates the identity pinned by the panel before a second release check.
// It does not authorize downloads or authenticate an unsigned release.
func ValidAsset(a Asset) bool {
	rel, ok := strings.CutPrefix(a.AssetURL, downloadPrefix)
	if !ok || !validDigest(a.AssetSHA256) {
		return false
	}
	rel = strings.ReplaceAll(strings.ReplaceAll(rel, "%2B", "+"), "%2b", "+")
	m := assetPath().FindStringSubmatch(rel)
	return m != nil && (a.AssetName == "" || m[1] == a.AssetName)
}

func (s *Service) assetNames(v string) []string {
	if s.native {
		return []string{"agy-cmd-v" + v + "-" + platformID + ".zip"}
	}
	return []string{"agy-cmd-v" + v + ".zip", "agy-cmd-" + v + ".zip"}
}

func trustedKeys() map[string]ed25519.PublicKey {
	der, _ := base64.StdEncoding.DecodeString(signingSPKI)
	key, _ := x509.ParsePKIXPublicKey(der)
	pub, _ := key.(ed25519.PublicKey)
	return map[string]ed25519.PublicKey{signingID: pub}
}

func stableTag(r Release) version {
	latest, tag := parseVersion(r.LatestVersion), parseVersion(r.ReleaseTag)
	if latest.text == "" || latest.text != tag.text || len(tag.pre) > 0 {
		return version{}
	}
	return latest
}

// signed binds the exact release fields, even if a caller marks a result verified.
// The canonical payload is shared with sidecars/panel/manifest-signature.mjs.
func (s *Service) signed(r Release) bool {
	v := stableTag(r)
	if v.text == "" || v.text != r.LatestVersion || !ValidAsset(r.Asset) ||
		r.AssetURL != downloadPrefix+r.ReleaseTag+"/"+r.AssetName || r.AssetFormat != "zip" ||
		r.Signature == nil || r.Signature.Alg != "ed25519" || r.SignatureKeyID != r.Signature.KeyID {
		return false
	}
	if !s.allowedName(v.text, r.AssetName) {
		return false
	}
	key := s.keys[r.SignatureKeyID]
	sig, err := base64.StdEncoding.Strict().DecodeString(r.Signature.Value)
	if err != nil || len(key) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize ||
		base64.StdEncoding.EncodeToString(sig) != r.Signature.Value {
		return false
	}
	if strings.ContainsAny(r.PublishedAt, "\r\n\x00") {
		return false
	}
	payload := strings.Join([]string{
		"agy-cmd-release-manifest-v1", "repo=" + repo,
		"version=" + v.text, "tag=" + r.ReleaseTag, "publishedAt=" + strings.TrimSpace(r.PublishedAt),
		"assetName=" + r.AssetName, "assetUrl=" + r.AssetURL, "assetSha256=" + strings.ToLower(r.AssetSHA256),
		"assetFormat=zip", "",
	}, "\n")
	return ed25519.Verify(key, []byte(payload), sig)
}

func (s *Service) allowedName(v, name string) bool {
	for _, candidate := range s.assetNames(v) {
		if candidate == name {
			return true
		}
	}
	return false
}

type manifestRecord struct {
	Asset
	Version     string     `json:"version"`
	Tag         string     `json:"tag"`
	PublishedAt string     `json:"publishedAt"`
	AssetFormat string     `json:"assetFormat"`
	Signature   *Signature `json:"signature"`
}

func (s *Service) staticRelease(data []byte) (Release, bool) {
	var m struct {
		manifestRecord
		Platforms map[string]manifestRecord `json:"platforms"`
	}
	if decode(data, &m) != nil {
		return Release{}, false
	}
	if !s.native || m.Platforms == nil {
		return s.verifyRecord(m.manifestRecord)
	}
	// The portable record stays readable by v2. Each native ZIP carries
	// its own signature over the same version, tag and publication time.
	root := &Service{keys: s.keys}
	if _, ok := root.verifyRecord(m.manifestRecord); !ok {
		return Release{}, false
	}
	chosen, ok := m.Platforms[platformID]
	if !ok || chosen.Version != m.Version || chosen.Tag != m.Tag || chosen.PublishedAt != m.PublishedAt {
		return Release{}, false
	}
	return s.verifyRecord(chosen)
}

func (s *Service) verifyRecord(m manifestRecord) (Release, bool) {
	if m.Signature == nil {
		return Release{}, false
	}
	m.Signature.Alg = strings.ToLower(strings.TrimSpace(m.Signature.Alg))
	m.Signature.KeyID = strings.TrimSpace(m.Signature.KeyID)
	m.Signature.Value = strings.TrimSpace(m.Signature.Value)
	m.AssetName = strings.TrimSpace(m.AssetName)
	m.AssetURL = strings.TrimSpace(m.AssetURL)
	m.AssetSHA256 = strings.ToLower(strings.TrimSpace(m.AssetSHA256))
	verified := true
	r := Release{
		Asset: m.Asset, LatestVersion: strings.TrimSpace(m.Version), ReleaseTag: strings.TrimSpace(m.Tag),
		PublishedAt: m.PublishedAt, AssetFormat: strings.TrimSpace(m.AssetFormat),
		Signature: m.Signature, SignatureKeyID: m.Signature.KeyID, ManifestVerified: &verified,
	}
	if !s.signed(r) {
		return Release{}, false
	}
	return r, true
}

// Eligible returns the panel's skipReason, or "" when silent installation is permitted.
// Settings, including a mid-flight toggle to disable installs, are owned by the caller.
func (s *Service) Eligible(r Release, currentVersion, failedVersion string) string {
	cur := parseVersion(currentVersion)
	if cur.text == "" {
		return "invalidVersion"
	}
	if r.Status != "update" {
		return "notUpdate"
	}
	latest := stableTag(r)
	switch {
	case latest.text == "":
		return "invalidVersion"
	case compare(latest, cur) != 1:
		return "notUpdate"
	case latest.core[0] != cur.core[0]:
		return "majorUpgrade"
	case !ValidAsset(r.Asset):
		return "noVerifiedAsset"
	case !s.signed(r):
		return "unverifiedSignature"
	case NormalizeVersion(failedVersion) == latest.text:
		return "failedCircuitOpen"
	}
	return ""
}
