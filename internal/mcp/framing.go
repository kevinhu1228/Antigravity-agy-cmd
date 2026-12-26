package mcp

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const (
	maxFrame  = 1 << 20
	maxHeader = 16 << 10
	maxText   = 16 << 10
)

var (
	errHeader = errors.New("Invalid Request: oversized header")
	errSize   = errors.New("Invalid Request: frame exceeds size limit")
)

// ReadSlice bounds allocations even if the peer never terminates a line.
// Determine the framing mode from the first chunk, before buffering a body.
func line(r *bufio.Reader, header bool) ([]byte, bool, error) {
	var data []byte
	for {
		part, err := r.ReadSlice('\n')
		if !header && len(data) == 0 {
			prefix := strings.ToLower(string(part[:min(16, len(part))]))
			header = strings.HasPrefix(prefix, "content-length:") || strings.HasPrefix(prefix, "content-type:")
		}
		data = append(data, part...)
		if header && len(data) > maxHeader {
			return nil, true, errHeader
		}
		if len(data) > maxFrame+1 {
			return nil, header, errSize
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil && (err != io.EOF || len(data) == 0 || header) {
			return nil, header, err
		}
		data = bytes.TrimSuffix(data, []byte{'\n'})
		if len(data) > maxFrame {
			return nil, header, errSize
		}
		return bytes.TrimSpace(data), header, nil
	}
}

func readFrame(r *bufio.Reader) ([]byte, bool, error) {
	for {
		data, framed, err := line(r, false)
		if err != nil {
			return nil, framed, err
		}
		if len(data) == 0 {
			continue
		}
		if !framed {
			return data, false, nil
		}
		size, total := -1, 0
		for len(data) > 0 {
			total += len(data) + 1
			if total > maxHeader {
				return nil, true, errHeader
			}
			k, v, ok := strings.Cut(string(data), ":")
			if ok && strings.EqualFold(k, "Content-Length") {
				v = strings.TrimSpace(v)
				n, parseErr := strconv.ParseUint(v, 10, 32)
				if parseErr != nil || n > maxFrame || size != -1 {
					return nil, true, errSize
				}
				size = int(n)
			}
			data, _, err = line(r, true)
			if err != nil {
				return nil, true, err
			}
		}
		if size < 0 {
			continue
		}
		body := make([]byte, size)
		_, err = io.ReadFull(r, body)
		if err == io.ErrUnexpectedEOF {
			err = io.EOF
		}
		return body, true, err
	}
}

func writeResponse(w io.Writer, reply any, framed bool) error {
	data := serialize(reply, false)
	if data == nil {
		return errors.New("unable to encode response")
	}
	if framed {
		if _, err := fmt.Fprintf(w, "Content-Length: %d\r\n\r\n", len(data)); err != nil {
			return err
		}
	} else {
		data = append(data, '\n')
	}
	_, err := w.Write(data)
	return err
}
