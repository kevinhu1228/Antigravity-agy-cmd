package mcp

import (
	"bufio"
	"bytes"
	"testing"
)

func FuzzFrames(f *testing.F) {
	for _, data := range []string{"", "Content-Length: 2\r\n\r\n{}", "Content-Type: application/json\nContent-Length: 3\n\n[]", "Content-Length: 1048577\n\n", "{bad}\n{}", "[]\n"} {
		f.Add([]byte(data))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		input := bytes.NewReader(data)
		reader := bufio.NewReader(input)
		for {
			before := input.Len() + reader.Buffered()
			body, _, err := readFrame(reader)
			if err != nil {
				return
			}
			if len(body) > maxFrame || input.Len()+reader.Buffered() >= before {
				t.Fatalf("unbounded frame or no progress")
			}
		}
	})
}
