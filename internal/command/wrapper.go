package command

import (
	"encoding/base64"
	"strings"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// Invocation keeps intent separate from execution. In particular, --orig-b64
// cannot make an actual failed verification into a harmless search miss.
type Invocation struct {
	Executed, Original string
	Wrapped, Conflict  bool
}

func decodeToken(token string) string {
	codec := base64.RawStdEncoding
	if strings.HasPrefix(token, "b:") {
		codec = base64.RawURLEncoding
		token = token[2:]
	}
	b, err := codec.Strict().DecodeString(strings.TrimRight(token, "="))
	if err != nil || !utf8.Valid(b) || strings.IndexByte(string(b), 0) >= 0 {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func Unwrap(raw string) Invocation {
	raw = strings.TrimSpace(raw)
	inv := Invocation{Executed: raw}
	if !strings.Contains(strings.ToLower(raw), "cli-filter") {
		return inv
	}
	// Only the two documented executables. Shell syntax after the wrapper must
	// remain visible to the integrity check instead of being silently dropped.
	shell := strings.TrimSpace(strings.TrimPrefix(raw, "&"))
	rest := shell
	exe, rest := wrapperWord(rest)
	sub, rest := wrapperWord(rest)
	switch exe {
	case "node", "node.exe":
		if sub != "cli-filter.mjs" {
			return inv
		}
	case "agy-dart", "agy-dart.exe":
		if sub != "cli-filter" {
			return inv
		}
	default:
		return inv
	}
	inv.Wrapped = true
	inv.Conflict = true
	if strings.ContainsAny(shell, ";|&\n\r\x60$<>%") {
		return inv
	}
	args := strings.Fields(rest)
	if len(args)%2 != 0 {
		return inv
	}
	values := map[string]string{}
	for i := 0; i < len(args); i += 2 {
		flag, v := args[i], args[i+1]
		if len(v) > 1 && (v[0] == '"' || v[0] == '\'') && v[0] == v[len(v)-1] {
			v = v[1 : len(v)-1]
		}
		if values[flag] != "" || strings.HasPrefix(v, "--") || !textutil.Match(`^[a-zA-Z0-9:._+/=-]+$`, v) {
			return inv
		}
		switch flag {
		case "--rule", "--session", "--b64", "--orig-b64", "--note":
			values[flag] = v
		default:
			return inv
		}
	}
	actual := decodeToken(values["--b64"])
	if actual == "" {
		return inv
	}
	inv.Executed = actual
	inv.Original = decodeToken(values["--orig-b64"])
	// The JS filter legitimately bounds git log and normalizes git diff
	// presentation. Only the executed command can grant a read-only
	// classification. A different verification target cannot earn credit.
	inv.Conflict = values["--orig-b64"] != "" && (inv.Original == "" ||
		CollapseWhitespace(inv.Original) != CollapseWhitespace(actual) &&
			!(ReadOnly(actual) && ReadOnly(inv.Original)))
	return inv
}

func wrapperWord(s string) (string, string) {
	if s == "" {
		return "", ""
	}
	var word, rest string
	if s[0] == '"' || s[0] == '\'' {
		var ok bool
		word, rest, ok = strings.Cut(s[1:], s[:1])
		if !ok || len(rest) > 0 && rest[0] != ' ' && rest[0] != '\t' {
			return "", ""
		}
	} else if i := strings.IndexAny(s, " \t"); i >= 0 {
		word, rest = s[:i], s[i:]
	} else {
		word = s
	}
	return strings.ToLower(word[strings.LastIndexAny(word, `/\`)+1:]), strings.TrimSpace(rest)
}
