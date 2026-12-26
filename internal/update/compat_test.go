package update

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

func nodeJSON(t *testing.T, script string, input any) []byte {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node differential test requires the original runtime")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	home := t.TempDir()
	cmd := exec.CommandContext(ctx, node, "--input-type=module", "-e", script)
	cmd.Dir = repoRoot
	cmd.Env = append(os.Environ(), "HOME="+home, "USERPROFILE="+home, "APPDATA="+home, "LOCALAPPDATA="+home, "TMP="+home, "TEMP="+home, "NODE_OPTIONS=")
	cmd.Stdin = bytes.NewReader(toJSON(t, input))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Node: %v %s", err, out)
	}
	return out
}

func TestNodeReleaseAndHookParity(t *testing.T) {
	s := testService(t)
	doc := read(t, "testdata", "latest-v2.18.4.json")
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) { return reply(200, string(doc)), nil })
	raw := nodeJSON(t, `
        import fs from 'node:fs';
        import {createVersionChecker} from './sidecars/panel/version-check.mjs';
        import {renderPinnedHooksManifest} from './sidecars/panel/version-update.mjs';
        const {manifest,root}=JSON.parse(fs.readFileSync(0,'utf8'));
        const check=createVersionChecker({
            getCurrentVersion:()=>'2.4.0',useStaticManifest:true,
            fetchImpl:async()=>({status:200,ok:true,json:async()=>manifest})
        });
        console.log(JSON.stringify({release:await check('manual'),hooks:JSON.parse(renderPinnedHooksManifest(fs.readFileSync('hooks.json'),root))}));
    `, map[string]any{"manifest": json.RawMessage(doc), "root": s.root})
	got := map[string]any{
		"release": s.Check(context.Background(), "manual", "cn", "", false),
		"hooks":   json.RawMessage(PinHooks(read(t, repoRoot, "hooks.json"), s.root)),
	}
	var node, goData map[string]any
	if decode(raw, &node) != nil || decode(toJSON(t, got), &goData) != nil || !reflect.DeepEqual(node, goData) {
		t.Fatalf("Node release %v / Go release %v, hooks equal %t", node["release"], goData["release"], reflect.DeepEqual(node["hooks"], goData["hooks"]))
	}
	// The actual v2.18.4 ZIP may be supplied by an offline release audit.
	if archive := os.Getenv("AGY_CMD_TEST_V2184_ZIP"); archive != "" {
		data, err := os.ReadFile(archive)
		if err != nil {
			t.Fatal(err)
		}
		r := got["release"].(Release)
		if digest(data) != r.AssetSHA256 {
			t.Fatal("fixture SHA-256 mismatch")
		}
		put(t, s.root, sidecarPath, read(t, repoRoot, sidecarPath))
		s.transport = roundTrip(func(req *http.Request) (*http.Response, error) {
			if req.URL.String() == r.AssetURL {
				return reply(200, string(data)), nil
			}
			return reply(200, string(doc)), nil
		})
		out := s.Install(context.Background(), Request{Version: "2.18.4", Expected: &r.Asset, Automatic: true, Source: "official"})
		if !out.OK || LocalVersion(s.root) != "2.18.4" {
			t.Fatalf("frozen ZIP: %+v %+v", out, out.Diagnostics)
		}
		t.Log("verified and installed signed frozen archive", out.VerifiedSHA256)
	}
}

func TestNodeRecoversGoTransaction(t *testing.T) {
	root := slot(t)
	put(t, root, "plugin.json", plugin("2.2.0"))
	put(t, root, "hooks/a.mjs", []byte("old"))
	tx := newTransaction(root, "2.2.0", "2.3.0")
	tx.move = func(a, b string) error {
		if strings.HasSuffix(filepath.ToSlash(b), "/hooks/b.mjs") || strings.Contains(filepath.ToSlash(a), "/backup/prev/") {
			return syscall.EBUSY
		}
		return os.Rename(a, b)
	}
	err := tx.apply(map[string][]byte{"plugin.json": plugin("2.3.0"), "hooks/a.mjs": []byte("new"), "hooks/b.mjs": []byte("added")}, false)
	if Reason(err) != "recovery" {
		t.Fatal(err)
	}
	raw := nodeJSON(t, `
        import fs from 'node:fs';
        import {recoverInterruptedUpdate} from './sidecars/panel/version-update.mjs';
        const root=JSON.parse(fs.readFileSync(0,'utf8'));
        console.log(JSON.stringify(await recoverInterruptedUpdate(root)));
    `, root)
	var out struct{ Status string }
	if decode(raw, &out) != nil || out.Status != "recovered" || string(read(t, root, "hooks/a.mjs")) != "old" || LocalVersion(root) != "2.2.0" {
		t.Fatal(string(raw))
	}
	absent(t, tx.work)
}
