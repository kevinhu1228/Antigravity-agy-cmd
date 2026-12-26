//go:build !darwin && !linux && !windows

package panel

import "context"

func watchNative(context.Context, string, []string, func(), func()) {}
