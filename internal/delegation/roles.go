// Package delegation normalizes single and batched calls, retaining exact
// positions for receipt correlation and selective research prompt overwrites.
package delegation

import (
	"encoding/json"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Object = protocol.Object
type Item struct {
	Raw                 Object
	Role, Model, Prompt string
}
type Request struct {
	ArrayKey string
	Entries  []any
	Items    []Item
}

func Parse(value any) Request {
	d := protocol.Maybe(value)
	if d == nil {
		return Request{}
	}
	r := Request{Entries: []any{d}}
	for _, key := range []string{"Subagents", "subagents"} {
		if v, ok := d[key]; ok {
			r.ArrayKey = key
			r.Entries = protocol.List(v)
			if raw, ok := v.(string); ok {
				if json.Unmarshal([]byte(raw), &r.Entries) != nil {
					r.Entries = nil
				}
			}
			break
		}
	}
	for _, entry := range r.Entries {
		x := protocol.Obj(entry)
		r.Items = append(r.Items, Item{x, protocol.Role(protocol.Pick(x, "TypeName", "typeName", "type_name")), protocol.Str(protocol.Pick(x, "Model", "model")), protocol.Unquote(protocol.Pick(x, "Prompt", "prompt"))})
	}
	return r
}
func (r Request) Kind() string {
	if r.ArrayKey != "" {
		return "batch"
	}
	if len(r.Items) > 0 {
		return "flat"
	}
	return "none"
}
func (r Request) Indices(role string) []int {
	var found []int
	for i, x := range r.Items {
		if x.Role == role {
			found = append(found, i)
		}
	}
	return found
}
func (r Request) Has(role string) bool {
	for _, x := range r.Items {
		if x.Role == role {
			return true
		}
	}
	return false
}
func (x Item) Light(active, configured string) bool {
	return x.Role == "self" && (protocol.Downgraded(x.Model, active, configured) || textutil.Match(`\[agy-cmd\s*→\s*(?:强规划·轻执行|轻模型执行)\]`, x.Prompt))
}
func (r Request) Light(active, configured string) bool {
	for _, x := range r.Items {
		if x.Light(active, configured) {
			return true
		}
	}
	return false
}
func (i Item) PromptKey() string {
	if _, ok := i.Raw["Prompt"]; ok {
		return "Prompt"
	}
	if _, ok := i.Raw["prompt"]; ok {
		return "prompt"
	}
	return "Prompt"
}
