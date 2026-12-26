package audit

import (
	"maps"
	"slices"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func lineSpan(before, after []string) (prefix, removed, added, suffix []string) {
	start, m, n := 0, len(before), len(after)
	for start < m && start < n && before[start] == after[start] {
		start++
	}
	for m > start && n > start && before[m-1] == after[n-1] {
		m--
		n--
	}
	return before[:start], before[start:m], after[start:n], before[m:]
}

// ExtractPurelyAddedTestBlocks uses a bounded longest-common-subsequence
// alignment. Only insertion runs that remove no old line are eligible for
// later edits during a red phase. Oversized comparisons grant no exemption.
func ExtractPurelyAddedTestBlocks(before, after string) [][]string {
	_, old, next, _ := lineSpan(normalizedLines(before), normalizedLines(after))
	m, n := len(old), len(next)
	result := [][]string{}
	add := func(lines []string) {
		if hashes := hashLines(lines); len(hashes) > 0 {
			result = append(result, hashes)
		}
	}
	if m == 0 {
		add(next)
		return result
	}
	if n == 0 || m > 200000/n {
		return result
	}
	// The cell budget bounds the maximum LCS length to floor(sqrt(200000)).
	stride := n + 1
	dp := make([]uint16, (m+1)*stride)
	for i := m - 1; i >= 0; i-- {
		for j := n - 1; j >= 0; j-- {
			k := i*stride + j
			if old[i] == next[j] {
				dp[k] = dp[k+stride+1] + 1
			} else {
				dp[k] = max(dp[k+stride], dp[k+1])
			}
		}
	}
	for i, j := 0, 0; i < m || j < n; {
		if i < m && j < n && old[i] == next[j] {
			i++
			j++
			continue
		}
		startOld, startNew := i, j
		for i < m || j < n {
			if i < m && j < n && old[i] == next[j] {
				break
			}
			k := i*stride + j
			if i < m && (j >= n || dp[k+stride] >= dp[k+1]) {
				i++
			} else {
				j++
			}
		}
		if startOld == i && j > startNew {
			add(next[startNew:j])
		}
	}
	return result
}

func hashIndex(haystack, needle []string) int {
	if len(needle) == 0 {
		return -1
	}
	for i := 0; i <= len(haystack)-len(needle); i++ {
		if haystack[i] == needle[0] && slices.Equal(haystack[i:i+len(needle)], needle) {
			return i
		}
	}
	return -1
}

func replaceBlock(blocks []Object, remove, add []string, prev, next string) bool {
	if len(remove) == 0 {
		return false
	}
	for _, block := range blocks {
		hashes, _ := block["hashes"].([]string)
		pos := -1
		if prev != "" {
			if i := hashIndex(hashes, append([]string{prev}, remove...)); i >= 0 {
				pos = i + 1
			}
		}
		if pos < 0 && next != "" {
			pos = hashIndex(hashes, append(remove, next))
		}
		// An isolated boilerplate line must not borrow a different block's waiver.
		if pos < 0 && (prev == "" && next == "" || len(remove) >= 2) {
			pos = hashIndex(hashes, remove)
		}
		if pos >= 0 {
			block["hashes"] = slices.Replace(hashes, pos, pos+len(remove), add...)
			return true
		}
	}
	return false
}

func coveredHunk(h Object, blocks []Object) bool {
	if h["strictlyAdditiveSafe"] == true {
		return true
	}
	a, b := normalizedLines(raw(h["before"])), normalizedLines(raw(h["after"]))
	target := hashLines(a)
	if len(target) >= 2 || len(target) == 1 && textutil.Len(strings.TrimSpace(raw(h["before"]))) >= 24 {
		if replaceBlock(blocks, target, hashLines(b), "", "") {
			return true
		}
	}
	prefix, removed, added, suffix := lineSpan(a, b)
	substantive := slices.ContainsFunc(removed, func(line string) bool {
		t := strings.TrimSpace(line)
		return textutil.Len(t) >= 24 && !matches(`^[}\]);,]+$`, t)
	})
	if !substantive {
		return false
	}
	var prev, next string
	if x := hashLines(prefix); len(x) > 0 {
		prev = x[len(x)-1]
	}
	if x := hashLines(suffix); len(x) > 0 {
		next = x[0]
	}
	return replaceBlock(blocks, hashLines(removed), hashLines(added), prev, next)
}

func IsTestEditCoveredByUnbaselined(file, entry Object) Object {
	uncovered := Object{"covered": false, "updatedBlocks": nil}
	if file == nil || entry == nil {
		return uncovered
	}
	if entry["createdNew"] == true {
		return Object{"covered": true, "updatedBlocks": entry["blocks"]}
	}
	prior, hunks := p.List(entry["blocks"]), p.List(file["_hunks"])
	if file["writeMode"] != "edit" || len(prior) == 0 || len(hunks) == 0 {
		return uncovered
	}
	blocks := make([]Object, 0, len(prior))
	for _, value := range prior {
		blk := maps.Clone(p.Obj(value))
		if blk == nil {
			return uncovered
		}
		blk["hashes"] = asStrings(blk["hashes"])
		blocks = append(blocks, blk)
	}
	for _, value := range hunks {
		if !coveredHunk(p.Obj(value), blocks) {
			return uncovered
		}
	}
	return Object{"covered": true, "updatedBlocks": blocks}
}
