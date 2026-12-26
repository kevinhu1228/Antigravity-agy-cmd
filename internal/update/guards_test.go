package update

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLocalSyncRequiresInstallationIdentity(t *testing.T) {
	for _, tc := range []struct {
		name     string
		manifest string
		source   string
	}{
		{"foreign", `{"name":"agy-dart","version":"2.3.0"}`, repoRoot},
		{"missing", "", repoRoot},
		{"nameless", `{"version":"2.3.0"}`, repoRoot},
		{"broken", "{", repoRoot},
		{"package only", "", repoRoot},
		{"foreign in-place", `{"name":"agy-dart","version":"2.3.0"}`, "."},
		{"missing source", `{"name":"agy-dart","version":"2.3.0"}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := slot(t)
			put(t, root, "notes.txt", []byte("user data"))
			if tc.manifest != "" {
				put(t, root, "plugin.json", []byte(tc.manifest))
			}
			if tc.name == "package only" || tc.name == "foreign" {
				put(t, root, "package.json", plugin("2.3.0"))
			}
			if tc.name == "foreign" {
				put(t, root, "skills/agy-cmd/SKILL.md", read(t, repoRoot, "skills/agy-cmd/SKILL.md"))
			}
			source := tc.source
			if source == "." {
				source = root
			}
			if ok, _, err := Sync(source, root); ok || Reason(err) != "pathConflict" {
				t.Errorf("accepted non-plugin directory: ok=%t err=%v", ok, err)
			}
			if string(read(t, root, "notes.txt")) != "user data" {
				t.Fatal("changed unrelated user data")
			}
			if tc.manifest != "" {
				if string(read(t, root, "plugin.json")) != tc.manifest {
					t.Fatal("replaced another plugin")
				}
			} else {
				absent(t, filepath.Join(root, "plugin.json"))
			}
			absent(t, filepath.Join(root, MarkerName))
		})
	}
}

func TestSlotOwnershipRecheckedUnderLock(t *testing.T) {
	root := slot(t)
	put(t, root, "plugin.json", plugin("2.3.0"))
	transaction := newTransaction(root, "2.3.0", "2.4.0")
	// A foreign plugin with the same version replaced the target during download.
	other := []byte(`{"name":"agy-dart","version":"2.3.0"}`)
	put(t, root, "plugin.json", other)
	put(t, root, "unrelated.txt", []byte("private"))
	err := transaction.apply(map[string][]byte{"plugin.json": plugin("2.4.0")}, false)
	if Reason(err) != "pathConflict" || !bytes.Equal(read(t, root, "plugin.json"), other) {
		t.Fatal("accepted changed slot identity", err)
	}
	if string(read(t, root, "unrelated.txt")) != "private" {
		t.Fatal("user file replaced")
	}
	absent(t, transaction.work)
}

func TestRecoveryDoesNotMutateForeignSlots(t *testing.T) {
	for _, manifest := range []string{"", `{"name":"agy-dart","version":"2.3.0"}`} {
		root := slot(t)
		original := toJSON(t, marker{Phase: "committed", Token: "foreign"})
		if manifest != "" {
			put(t, root, "plugin.json", []byte(manifest))
		}
		put(t, root, "unrelated.txt", []byte("user data"))
		put(t, root, MarkerName, original)
		if _, _, err := Sync(repoRoot, root); Reason(err) != "pathConflict" {
			t.Fatal(err)
		}
		if !bytes.Equal(read(t, root, MarkerName), original) || string(read(t, root, "unrelated.txt")) != "user data" {
			t.Fatal("foreign slot mutated")
		}
	}
}

func TestRecoveryJournalAloneCannotClaimUnidentifiedFiles(t *testing.T) {
	root := slot(t)
	work := filepath.Join(filepath.Dir(root), workPrefix+"stray")
	m := marker{Phase: "recovery", Token: "stray", WorkName: filepath.Base(work)}
	j := journal{Token: m.Token, Fresh: true, Ordered: []string{"notes.txt"}, Obsolete: []string{}}
	put(t, root, "notes.txt", []byte("user data"))
	put(t, root, MarkerName, toJSON(t, m))
	put(t, work, journalFile, toJSON(t, j))
	if _, _, err := Sync(repoRoot, root); Reason(err) != "pathConflict" {
		t.Errorf("claimed ordinary directory through a stray journal: %v", err)
	}
	if string(read(t, root, "notes.txt")) != "user data" || !owned(root, m) || !exists(work) {
		t.Fatal("changed an unrelated directory or consumed its journal")
	}
}

func TestLegacyRepairAndExplicitLocalRollback(t *testing.T) {
	root := slot(t)
	put(t, root, "package.json", plugin("2.3.0"))
	put(t, root, "skills/agy-cmd/SKILL.md", read(t, repoRoot, "skills/agy-cmd/SKILL.md"))
	put(t, root, "hooks/bootstrap.mjs", read(t, repoRoot, "hooks/bootstrap.mjs"))
	put(t, root, MarkerName, toJSON(t, marker{Phase: "staging", PID: os.Getpid()}))
	if _, _, err := Sync(repoRoot, root); Reason(err) != "busy" {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, MarkerName)); err != nil {
		t.Fatal(err)
	}
	if ok, _, err := Sync(repoRoot, root); !ok || err != nil {
		t.Fatal("legacy missing plugin.json repair", err)
	}
	put(t, root, "plugin.json", plugin("99.0.0"))
	if ok, _, err := Sync(repoRoot, root); !ok || err != nil || LocalVersion(root) != LocalVersion(repoRoot) {
		t.Fatal("explicit install must allow local rollback", ok, err)
	}
}

func TestOnlineInstallRejectsSignedOlderVersion(t *testing.T) {
	s, _, doc, asset := fakeRelease(t, false)
	put(t, s.root, "plugin.json", plugin("2.6.0"))
	s.transport = roundTrip(func(req *http.Request) (*http.Response, error) {
		if req.URL.String() != rawManifest {
			t.Errorf("unexpected download %s", req.URL)
		}
		return reply(200, string(doc)), nil
	})
	for _, auto := range []bool{false, true} {
		result := s.Install(context.Background(), Request{Version: "2.5.0", Source: "official", Expected: &asset, Automatic: auto})
		if result.OK || result.Reason != "releaseChanged" || !result.AlreadyCurrent || LocalVersion(s.root) != "2.6.0" {
			t.Fatal("accepted an online downgrade", result)
		}
	}
}

func TestNativeEntryPointIsReplacedAfterResources(t *testing.T) {
	root := slot(t)
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	tx := newTransaction(root, "", "2.4.0")
	files := map[string][]byte{}
	want := []string{"hooks/lib/x.mjs", "sidecars/panel/index.html", "skills/agy-cmd/SKILL.md", nativeRel(), "hooks.json", sidecarPath, "hooks/bootstrap.mjs", "plugin.json"}
	for _, name := range want {
		files[name] = []byte("sample")
	}
	if err := tx.makePlan(files, false); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(tx.plan.Ordered, want) {
		t.Fatalf("replacement order %v; want %v", tx.plan.Ordered, want)
	}
}
