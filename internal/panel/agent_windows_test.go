package panel

import (
	"context"
	"testing"
)

func TestAgentWindowHidden(t *testing.T) {
	isolate(t)
	cmd := agentCommand(context.Background(), []string{"get-conversation-metadata", "local"}, "")
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatal("agent process can flash a console window")
	}
}
