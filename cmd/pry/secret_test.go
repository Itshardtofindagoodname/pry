package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func cfgPath() string { return filepath.Join(pryHome(), "config.json") }

// The saved connection must survive every kind of pry reading and writing it: older builds, newer builds, two at once.
func TestSavedConnectionSurvivesSaveAndLoad(t *testing.T) {
	t.Setenv("PRY_HOME", t.TempDir())
	g := &Global{Mode: "local", Port: 7777, Hub: filepath.Join(pryHome(), "hub"), Token: "orgtoken-1234567890", Deploy: &Deploy{URL: "https://x.example", Token: "Ul9lPkqKdwCKouWLUfgnpFXuNchk"}}
	if err := g.save(); err != nil {
		t.Fatal(err)
	}
	disk, _ := os.ReadFile(cfgPath())
	if !strings.Contains(string(disk), "Ul9lPkqKdwCKouWLUfgnpFXuNchk") || strings.Contains(string(disk), sealedPrefix) {
		t.Fatalf("the token must be stored as plain text so every build of pry can read it:\n%s", disk)
	}
	if back := loadGlobal(); back.Deploy == nil || back.Deploy.Token != "Ul9lPkqKdwCKouWLUfgnpFXuNchk" || back.Token != "orgtoken-1234567890" {
		t.Fatalf("the connection did not survive: %+v", back.Deploy)
	}
	if ents, _ := os.ReadDir(pryHome()); len(ents) != 1 { // no temporary file is left behind
		t.Fatalf("leftover files: %v", ents)
	}
}

func TestAnEarlierSealedConfigIsOpenedAndWrittenBackAsPlainText(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("sealing existed on Windows only")
	}
	t.Setenv("PRY_HOME", t.TempDir())
	s, err := seal("Ul9lPkqKdwCKouWLUfgnpFXuNchk")
	if err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(pryHome(), 0o700)
	os.WriteFile(cfgPath(), []byte(`{"mode":"local","deploy":{"url":"https://x.example","token":"`+s+`"}}`), 0o600)
	g := loadGlobal()
	if g.Deploy == nil || g.Deploy.Token != "Ul9lPkqKdwCKouWLUfgnpFXuNchk" {
		t.Fatalf("a sealed token was not opened: %+v", g.Deploy)
	}
	if disk, _ := os.ReadFile(cfgPath()); strings.Contains(string(disk), sealedPrefix) || !strings.Contains(string(disk), "Ul9lPkqKdwCKouWLUfgnpFXuNchk") {
		t.Fatalf("it was not written back as plain text:\n%s", disk)
	}
}

func TestADamagedConfigIsNeverOverwritten(t *testing.T) {
	t.Setenv("PRY_HOME", t.TempDir())
	os.MkdirAll(pryHome(), 0o700)
	os.WriteFile(cfgPath(), []byte(`{"mode":"local","deploy":{"url":"https://x.example","token":"keepme"`), 0o600) // cut off half way
	g := loadGlobal()
	if err := g.save(); err == nil {
		t.Fatal("saving over a file that could not be read would throw the saved connection away")
	}
	if disk, _ := os.ReadFile(cfgPath()); !strings.Contains(string(disk), "keepme") {
		t.Fatalf("the damaged file was changed: %s", disk)
	}
}
