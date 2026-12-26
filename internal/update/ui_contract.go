package update

import assets "github.com/zou172866/Antigravity-agy-cmd"

// ValidPanelUI checks the host-facing pane contract independently of how
// the launcher is pinned. Additional views and host metadata are allowed.
func ValidPanelUI(spec map[string]any) bool {
	if spec["restart_policy"] != "always" || spec["has_web_ui"] != true {
		return false
	}
	ui, _ := spec["ui_config"].(map[string]any)
	views, _ := ui["views"].([]any)
	for _, v := range views {
		view, _ := v.(map[string]any)
		if view["path"] == "/" && view["entrypoint"] == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" {
			return true
		}
	}
	return false
}

func validPane(data []byte) bool {
	var doc map[string]any
	return decode(data, &doc) == nil && ValidPanelUI(doc)
}

// Use the embedded descriptor only to repair the same installed version.
// Never substitute the package.json display fallback for a plugin identity.
func panelTemplate(root, version string, raw []byte) ([]byte, error) {
	if validPane(raw) {
		return raw, nil
	}
	name, err := manifestName(root, "plugin.json")
	if err != nil || name != pluginName || version == "" {
		return nil, incomplete
	}
	meta, err := assets.Files.ReadFile("plugin.json")
	var build identity
	if err != nil || decode(meta, &build) != nil || build.Name != name || NormalizeVersion(build.Version) != version {
		return nil, incomplete
	}
	template, err := assets.Files.ReadFile(sidecarPath)
	if err != nil || !validPane(template) {
		return nil, incomplete
	}
	return template, nil
}
