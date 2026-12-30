package evidence

import (
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type editResult struct {
	failed, applied, aborted, planBlocked bool
	partial                               Object
	verify                                *commandResult
}

func partialReceipt(body string) Object {
	receipt := Object{"isPartial": false, "writtenCount": nil, "appliedFiles": nil}
	if !textutil.Match(`(?i)Partial edit applied\b`, body) {
		return receipt
	}
	receipt["isPartial"] = true
	if m := textutil.RE(`(?i)Partial edit applied\s*\(\s*(\d+)\s*/\s*(\d+)\s+file\(s\)\s+written`).FindStringSubmatch(body); m != nil {
		n := num(m[1])
		receipt["writtenCount"] = n
		if n == 0 {
			receipt["appliedFiles"] = []string{}
			return receipt
		}
	}
	if i := textutil.RE(`(?im)^Applied:\s*$`).FindStringIndex(body); i != nil {
		list := []string{}
		for line := range strings.SplitSeq(strings.TrimPrefix(body[i[1]:], "\n"), "\n") {
			m := textutil.RE(`^\s*-\s+(.+)$`).FindStringSubmatch(line)
			if m == nil {
				break
			}
			item := textutil.RE(`(?i):\s+(?:(?:updated|created|modified|edited|replaced)\b|lines\s+[+-]?\d+).*`).ReplaceAllString(m[1], "")
			if item = strings.TrimSpace(item); item != "" {
				list = append(list, item)
			}
		}
		if len(list) > 0 {
			receipt["appliedFiles"] = list
		}
	}
	return receipt
}
func (r result) edit(tool string, artifact bool, verifyCmd string) editResult {
	batch := tool == "apply_edits"
	write := p.OneOf(tool, "write_file", "write_to_file")
	v := editResult{}
	const edited = `Applied edits to [1-9]\d* file\(s\):`
	if batch {
		v.partial = partialReceipt(r.body)
	}
	changed := batch && (textutil.Match(`(?im)^\s*`+edited, r.body) || v.partial["isPartial"] == true && p.Int(v.partial["writtenCount"], -1) != 0)
	v.aborted = !changed && textutil.Match(`(?i)^\s*(?:(?:Atomic edit aborted|Edit aborted|Validation failed)\s*\(0 files modified\)|Write failed \(changes rolled back\)|Encountered error in step execution|Tool error \(|Error(?:\s*\[[A-Z0-9_]+\])?:)`, r.body)
	v.failed = !changed && (r.explicit || v.aborted)
	if v.failed && write {
		msg := r.err + "\n" + r.body
		v.planBlocked = textutil.Match(planBlock, msg) || artifact && textutil.Match(artifactRefusal, msg)
	}
	if batch && !v.aborted {
		if m := textutil.RE(`(?i)Verify \[(PASS|FAIL|TIMEOUT)[^\]]*\]`).FindStringSubmatchIndex(r.body); m != nil {
			v.verify = &commandResult{isVerify: true, terminal: true, failed: !strings.EqualFold(r.body[m[2]:m[3]], "PASS")}
			if v.verify.failed {
				v.verify.phase, v.verify.signature = r.phase(""), r.signature()
			} else if _, output, _ := strings.Cut(r.body[m[1]:], "\n"); v.verify.emptyRun(verifyCmd, output, 0) {
				v.verify.empty, v.verify.terminal = true, false
			}
		}
	}
	if !v.failed {
		switch {
		case batch:
			v.applied = textutil.Match(`(?i)^`+edited, r.body)
		case write:
			v.applied = textutil.Match(`(?i)^(?:Created file\b|File (?:successfully )?created\b|Successfully created\b|Appended (?:to )?file\b|Overwrote file\b)`, r.body)
		default:
			v.applied = textutil.Match(`(?i)^(?:Made [1-9]\d* replacements? in\b|Applied [1-9]\d* edits?\b|Successfully (?:edited|modified|replaced|applied|updated)\b|(?:File|The file)\b[^\r\n]{0,500}\b(?:edited|modified|updated)|Applied (?:the )?(?:edit|change))`, r.body)
		}
	}
	return v
}
