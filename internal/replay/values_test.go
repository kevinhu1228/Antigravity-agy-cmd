package replay

import (
	"fmt"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Only the test wire represents JS Maps/Sets. Production event adapters
// use ordinary documents with decimal step keys.
func fromJS(v any) any {
	switch value := v.(type) {
	case []any:
		for i, s := range value {
			value[i] = fromJS(s)
		}
	case obj:
		if len(value) == 1 {
			if rows, ok := value["$map"].([]any); ok {
				out := obj{}
				for _, row := range rows {
					if pair := p.List(row); len(pair) == 2 {
						out[fmt.Sprint(pair[0])] = fromJS(pair[1])
					}
				}
				return out
			}
			if entries, ok := value["$set"].([]any); ok {
				return fromJS(entries)
			}
		}
		for k, s := range value {
			value[k] = fromJS(s)
		}
	}
	return v
}
func (r request) objects(i int) []obj {
	result := []obj{}
	for _, x := range p.List(r.arg(i)) {
		if v := p.Obj(x); v != nil {
			result = append(result, v)
		}
	}
	return result
}
