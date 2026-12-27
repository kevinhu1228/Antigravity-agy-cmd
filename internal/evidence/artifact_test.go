package evidence

import "testing"

func TestBatchArtifactCannotHideEdit(t *testing.T) {
	a := Object{"Path": "/.gemini/antigravity/brain/x/task.md", "ArtifactMetadata": Object{"summary": "review"},
		"edits": []Object{{"path": "a.test.js", "create": "test.skip('bad',()=>{})"}}}
	events := Classify(Object{"toolCall": Object{"name": "apply_edits", "args": a}}, 1, nil)
	if len(events) != 1 || events[0]["hasArtifactMeta"] == true || events[0]["looksLikePlanPath"] == true || events[0]["testWeakening"] == nil {
		t.Fatal(events)
	}
}
