// Package protocol decodes the host's evolving JSON shapes. Unknown keys in
// persistent documents are preserved, missing values stay distinct from false.
package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"time"
)

type Object = map[string]any

func Parse(data []byte) Object {
	var v Object
	if json.Unmarshal(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")), &v) != nil {
		return nil
	}
	return v
}
func Obj(v any) Object { d, _ := v.(Object); return d }
func Maybe(v any) Object {
	if s, ok := v.(string); ok {
		return Parse([]byte(s))
	}
	return Obj(v)
}
func List(v any) []any {
	switch a := v.(type) {
	case []any:
		return a
	case []Object:
		r := make([]any, len(a))
		for i := range a {
			r[i] = a[i]
		}
		return r
	case []string:
		r := make([]any, len(a))
		for i := range a {
			r[i] = a[i]
		}
		return r
	}
	return nil
}

// Objects preserves array order for both decoded JSON and typed receipts.
// A typed input is a read-only view. Callers that sort it must clone first.
func Objects(v any) []Object {
	if rows, ok := v.([]Object); ok {
		return rows
	}
	items := List(v)
	rows := make([]Object, 0, len(items))
	for _, item := range items {
		if row := Obj(item); row != nil {
			rows = append(rows, row)
		}
	}
	return rows
}

// TrimmedStrings returns a fresh list for user-facing labels and paths.
// Keep command arguments and positional lists out of this conversion.
func TrimmedStrings(v any) []string {
	out := []string{}
	for _, item := range List(v) {
		if s := Str(item); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func At(d Object, keys ...string) any {
	var v any = d
	for _, key := range keys {
		v = Obj(v)[key]
	}
	return v
}
func Pick(d Object, keys ...string) any {
	for _, k := range keys {
		if v := d[k]; v != nil {
			return v
		}
	}
	return nil
}
func Str(v any) string { s, _ := v.(string); return strings.TrimSpace(s) }
func First(values ...any) string {
	for _, v := range values {
		if s := Str(v); s != "" {
			return s
		}
	}
	return ""
}
func Field(d Object, keys ...string) string {
	for _, k := range keys {
		if s := Str(d[k]); s != "" {
			return s
		}
	}
	return ""
}
func Number(v any) (int64, bool) {
	switch x := v.(type) {
	case float64:
		if math.Trunc(x) == x && x >= math.MinInt64 && x < math.MaxInt64 {
			return int64(x), true
		}
	case int:
		return int64(x), true
	case int64:
		return x, true
	}
	return 0, false
}
func Int(v any, fallback ...int) int {
	if n, ok := Number(v); ok {
		return int(n)
	}
	if len(fallback) > 0 {
		return fallback[0]
	}
	return 0
}
func Unquote(v any) string {
	s := Str(v)
	if strings.HasPrefix(s, `"`) {
		var q string
		if json.Unmarshal([]byte(s), &q) == nil {
			return strings.TrimSpace(q)
		}
	}
	return s
}
func Role(v any) string {
	s := Unquote(v)
	if strings.Contains(s, `"`) {
		return ""
	}
	return strings.ToLower(s)
}
func Digest(s string, n int) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])[:n]
}
func ISO(now time.Time) string { return now.UTC().Format("2006-01-02T15:04:05.000Z07:00") }
func OneOf(s string, values ...string) bool {
	for _, v := range values {
		if s == v {
			return true
		}
	}
	return false
}
