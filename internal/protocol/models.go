package protocol

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Tier struct {
	Tier   string `json:"tier"`
	Rank   int    `json:"rank"`
	Effort string `json:"effort"`
}

const orchestrator = `(?i)(?:^|[^a-z])orchestrator(?:$|[^a-z])`

func Effort(raw string) string {
	if raw == "" {
		return "unknown"
	}
	if textutil.Match(`(?i)\(\s*(?:extra|max)\s*\)`, raw) {
		return "xhigh"
	}
	for _, e := range []struct{ name, pattern string }{
		{"minimal", "minimal"}, {"xhigh", `(?:x|extra)[-_\s]?high`}, {"high", "high"}, {"medium", "med(?:ium)?"}, {"low", "low"},
	} {
		if textutil.Match(`(?i)(?:^|[^a-z])`+e.pattern+`(?:$|[^a-z])`, raw) {
			return e.name
		}
	}
	return "unknown"
}
func Identity(raw string) string {
	s := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(raw)), "_", "-")
	if s == "" {
		return ""
	}
	if textutil.Match(orchestrator, s) {
		return "orchestrator"
	}
	if m := textutil.RE(`^(?:gemini(?:[-\s]+4(?:\.\d+)?)?[-\s]+)?(neon|carbon|helium|hydrogen|argon)\b`).FindStringSubmatch(s); m != nil {
		return m[1]
	}
	s = textutil.RE(`(?:^|[-\s(]+)(?:x[-\s]?high|extra[-\s]?high|high|medium|med|low|minimal)\)?$|\s*\(\s*(?:max|extra)\s*\)$`).ReplaceAllString(s, "")
	return textutil.RE(`[\s./-]+`).ReplaceAllString(s, "-")
}
func SameModel(a, b string) bool { id := Identity(a); return id != "" && id == Identity(b) }
func Model(raw string) Tier {
	e := Effort(raw)
	switch {
	case textutil.Match(orchestrator, raw):
		return Tier{"orchestrator", 0, e}
	case textutil.Match(`(?i)\bflash[-_\s]*lite\b|\b(?:helix|haiku|mini)\b|\b(?:gpt|o\d)\S*mini\b`, raw):
		return Tier{"lite", 1, e}
	case textutil.Match(`(?i)\b(?:hydrogen|helium)\b|\bgemini[-_\s]*flash[-_\s]*worker\b|\b(?:gemini[-_\s]*(?:2\.5|3(?:\.\d+)?)[-_/\s]*)?flash\b`, raw):
		return Tier{"mid_flash", 2, e}
	case textutil.Match(`(?i)\b(?:carbon|argon|neon|opus|fable|sonnet)\b|\bgemini[-_\s]*(?:(?:2\.5|[34](?:\.\d+)?)[-_/\s]*)?pro\b|\bgpt[-_\s]*(?:5(?:\.\d+)?|4\.1|4o)\b|\bo[134](?:\b|-pro|-high)`, raw):
		return Tier{"premium", 3, e}
	}
	return Tier{"unknown", 0, e}
}
func SameLow(active, configured string) Object {
	raw := First(active, configured)
	id := Identity(raw)
	r := Object{"supported": nil, "family": "", "displayHint": ""}
	switch {
	case OneOf(id, "neon", "carbon", "helium", "hydrogen"):
		r["supported"], r["family"], r["displayHint"] = true, id, "Gemini "+strings.ToUpper(id[:1])+id[1:]+" (Low)"
	case Model(raw).Tier != "unknown" || textutil.Match(`(?i)^(?:claude|gpt|o[1-4]|gemini[-_\s]+(?:2\.5|3(?:\.\d+)?))\b`, strings.ReplaceAll(raw, "_", "-")):
		r["supported"], r["family"] = false, id
	}
	return r
}

func Downgraded(request, active, configured string) bool {
	request = Role(request)
	if OneOf(request, "", "inherit", "pro") {
		return false
	}
	if OneOf(request, "flash", "flash_lite") {
		return true
	}
	want := Model(request)
	main := First(active, configured)
	current := Model(main)
	if current.Effort == "unknown" && (active == "" || SameModel(active, configured)) {
		current.Effort = Effort(configured)
	}
	if request == "same_low" {
		return !OneOf(current.Effort, "low", "minimal")
	}
	if OneOf(want.Effort, "low", "minimal") {
		return main == "" || !SameModel(request, main) || current.Effort != want.Effort
	}
	return want.Rank > 0 && (want.Rank < current.Rank || current.Rank == 0 && want.Tier == "lite")
}
