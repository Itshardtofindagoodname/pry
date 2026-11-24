package repo

import "testing"

func TestMetaIcon(t *testing.T) {
	ok := map[string]string{"": "pry", "pry": "pry", "logo.png": "logo.png", `assets\logo.SVG`: "assets/logo.SVG"}
	for in, want := range ok {
		m := DefaultMeta("x")
		m.Icon = in
		if err := m.Validate(); err != nil || m.Icon != want {
			t.Errorf("icon %q: got %q, %v; want %q", in, m.Icon, err, want)
		}
	}
	for _, in := range []string{"🚀", "../logo.png", "/etc/logo.png", "notes.txt"} {
		m := DefaultMeta("x")
		m.Icon = in
		if m.Validate() == nil {
			t.Errorf("icon %q should be rejected", in)
		}
	}
	if !isLogoPath("a/b.webp") || isLogoPath("🚀") {
		t.Error("isLogoPath")
	}
}
