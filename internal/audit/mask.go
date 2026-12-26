package audit

import (
	"path/filepath"
	"strings"
	"unicode/utf8"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Scanner offsets stay byte-aligned with the original text. This allows the
// stub classifier to inspect literal arguments without treating their content
// as executable code.
type scanner struct {
	src               string
	out               []byte
	comments          func(string)
	template          []int
	regexOK, afterDot bool
}

func (s *scanner) erase(start, end int) {
	for i := start; i < end; i++ {
		if s.out[i] != '\n' {
			s.out[i] = ' '
		}
	}
}

func (s *scanner) comment(i int, block bool) int {
	end := len(s.src)
	if block {
		if at := strings.Index(s.src[i+2:], "*/"); at >= 0 {
			end = i + at + 4
		}
	} else if at := strings.IndexByte(s.src[i:], '\n'); at >= 0 {
		end = i + at
	}
	if s.comments != nil {
		s.comments(s.src[i:end])
	}
	s.erase(i, end)
	return end
}

func identifier(c byte) bool {
	return c == '$' || c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}
func digit(c byte) bool { return c >= '0' && c <= '9' }

func (s *scanner) jsRegex(start int) int {
	inClass := false
	for j := start + 1; j < len(s.src); j++ {
		switch s.src[j] {
		case '\r', '\n':
			return start
		case '\\':
			j++
		case '[':
			inClass = true
		case ']':
			inClass = false
		case '/':
			if inClass {
				continue
			}
			s.erase(start+1, j)
			j++
			for j < len(s.src) && (s.src[j] >= 'a' && s.src[j] <= 'z' || s.src[j] >= 'A' && s.src[j] <= 'Z') {
				j++
			}
			s.regexOK, s.afterDot = false, false
			return j
		}
	}
	return start
}

// Consume one literal or template chunk, preserving delimiters. Nested
// template expressions resume ordinary code scanning until their closing }.
func (s *scanner) literal(i int, delimiter string, template, escapes bool) int {
	start := i
	for i < len(s.src) {
		switch {
		case escapes && s.src[i] == '\\':
			i++
			if i < len(s.src) && (len(delimiter) > 1 || template || s.src[i] != '\n') {
				i++
			}
		case template && strings.HasPrefix(s.src[i:], "$"+"{"):
			s.template = append(s.template, 0)
			s.regexOK, s.afterDot = true, false
			s.erase(start, i)
			return i + 2
		case strings.HasPrefix(s.src[i:], delimiter):
			s.erase(start, i)
			return i + len(delimiter)
		case s.src[i] == '\n' && escapes && len(delimiter) == 1 && delimiter != "\x60":
			s.erase(start, i)
			return i
		default:
			i++
		}
	}
	s.erase(start, i)
	return i
}

func (s *scanner) rustRaw(i int) int {
	if i > 0 && (identifier(s.src[i-1]) || digit(s.src[i-1])) {
		return i
	}
	start := i + 1
	for start < len(s.src) && s.src[start] == '#' {
		start++
	}
	if start == len(s.src) || s.src[start] != '"' {
		return i
	}
	hashes := s.src[i+1 : start]
	s.erase(i, start)
	end := s.literal(start+1, `"`+hashes, false, false)
	if len(hashes) > 0 && strings.HasSuffix(s.src[:end], `"`+hashes) {
		s.erase(end-len(hashes), end)
	}
	return end
}

func (s *scanner) jsToken(i int) int {
	ch := s.src[i]
	if identifier(ch) {
		end := i + 1
		for end < len(s.src) && (identifier(s.src[end]) || digit(s.src[end])) {
			end++
		}
		s.regexOK = !s.afterDot && p.OneOf(s.src[i:end], "return", "case", "throw", "typeof", "void", "delete", "in", "of", "new", "yield", "await", "instanceof", "else", "do")
		s.afterDot = false
		return end
	}
	if (ch == '+' || ch == '-') && i+1 < len(s.src) && s.src[i+1] == ch {
		s.regexOK, s.afterDot = false, false
		return i + 2
	}
	if strings.IndexByte(" \n\t\r\v\f", ch) < 0 {
		s.afterDot = ch == '.'
		switch {
		case digit(ch) || ch == '.' || ch == ')' || ch == ']':
			s.regexOK = false
		case strings.IndexByte("([,=:;!&|?{}+~^%<>-/", ch) >= 0:
			s.regexOK = true
		}
	}
	return i + 1
}

func maskAligned(src, file string, comments func(string)) string {
	if src == "" {
		return ""
	}
	ext := strings.ToLower(filepath.Ext(cleanPath(file)))
	hash := p.OneOf(ext, ".py", ".rb", ".ex", ".exs", ".sh", ".ps1")
	triple := p.OneOf(ext, ".py", ".dart", ".kt", ".java", ".swift", ".ex", ".exs")
	js := matches(jsExt, ext)
	s := scanner{src: src, out: []byte(src), comments: comments, regexOK: true}
	for i := 0; i < len(src); {
		ch := src[i]
		switch {
		case hash && ch == '#' || !hash && strings.HasPrefix(src[i:], "//"):
			i = s.comment(i, false)
		case !hash && strings.HasPrefix(src[i:], "/*"):
			i = s.comment(i, true)
		case js && s.regexOK && ch == '/':
			if end := s.jsRegex(i); end > i {
				i = end
			} else {
				i = s.jsToken(i)
			}
		case js && len(s.template) > 0 && (ch == '{' || ch == '}'):
			top := len(s.template) - 1
			if ch == '{' {
				s.template[top]++
			} else if s.template[top] > 0 {
				s.template[top]--
			} else {
				s.template = s.template[:top]
				s.regexOK, s.afterDot = false, false
				i = s.literal(i+1, "\x60", true, true)
				continue
			}
			i = s.jsToken(i)
		case ext == ".rs" && ch == 'r':
			if end := s.rustRaw(i); end > i {
				i = end
			} else {
				i++
			}
		case ext == ".rs" && ch == '\'':
			lit := re(`^'(?:[^'\\\r\n]|\\[^'\r\n]{1,6})'`).FindString(src[i:])
			if lit == "" {
				i++
			} else {
				s.erase(i+1, i+len(lit)-1)
				i += len(lit)
			}
		case ch == '"' || ch == '\'' || ch == '`' && (js || ext == ".go"):
			width := 1
			if triple && (ch == '"' || ext == ".py" || ext == ".dart") && i+2 < len(src) && src[i+1] == ch && src[i+2] == ch {
				width = 3
			}
			s.regexOK, s.afterDot = false, false
			i = s.literal(i+width, src[i:i+width], js && ch == '`', ch != '`' || js)
		case js:
			i = s.jsToken(i)
		default:
			i++
		}
	}
	return string(s.out)
}

// Standalone masks preserve the UTF-16 offsets used by the original host.
func MaskCodeForAudit(text, file string) string {
	masked := maskAligned(text, file, nil)
	var out strings.Builder
	last := 0
	for i, r := range text {
		if r < utf8.RuneSelf || masked[i] != ' ' {
			continue
		}
		_, size := utf8.DecodeRuneInString(text[i:])
		out.WriteString(masked[last:i])
		out.WriteByte(' ')
		if r > 0xffff {
			out.WriteByte(' ')
		}
		last = i + size
	}
	if last == 0 {
		return masked
	}
	out.WriteString(masked[last:])
	return out.String()
}
