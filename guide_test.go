package assets

import (
	"bytes"
	"strings"
	"testing"
)

func TestNativeGuidesPreservePublicOptions(t *testing.T) {
	for _, file := range []string{"SKILL.md", "references/cli-config.md"} {
		original, err := Files.ReadFile("skills/agy-cmd/" + file)
		if err != nil {
			t.Fatal(err)
		}
		for _, exe := range []string{"hooks/agy-cmd", "hooks/agy-cmd.exe"} {
			native := NativeGuide(original, exe)
			if len(native) > len(original) || !bytes.Contains(native, []byte("./"+exe+" --tier --json")) || bytes.Contains(native, []byte("node scripts/setup-auto-router.mjs")) {
				t.Errorf("size or command regression in %s: %d -> %d", file, len(original), len(native))
			}
			if !bytes.Equal(native, NativeGuide(native, exe)) {
				t.Fatal("renderer is not idempotent")
			}
			for _, line := range strings.Split(string(original), "\n") {
				if _, cmd, ok := strings.Cut(line, "node scripts/setup-auto-router.mjs "); ok && !strings.Contains(string(native), "./"+exe+" "+cmd) {
					t.Error("lost command", cmd)
				}
			}
		}
	}
}
