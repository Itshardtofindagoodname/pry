package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const maxBinary = 200 << 20

// binaryName is the file the build produces for this platform (see scripts/build.ps1).
func binaryName() string {
	if runtime.GOOS == "windows" && runtime.GOARCH == "amd64" {
		return "pry.exe"
	}
	n := "pry-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		n += ".exe"
	}
	return n
}

func updateSource() string {
	for _, s := range []string{os.Getenv("PRY_UPDATE_SOURCE"), glob.UpdateSource} {
		if s != "" {
			return s
		}
	}
	return ""
}

// fetchBinary reads the newest binary for this platform from a folder or an https:// address.
func fetchBinary(src, name string) ([]byte, error) {
	if !strings.Contains(src, "://") {
		b, err := os.ReadFile(filepath.Join(src, name))
		if err != nil {
			return nil, fmt.Errorf("no %s in %s (build pry first, or point the update source somewhere else: pry config update-source <folder|https://...>)", name, src)
		}
		return b, nil
	}
	u, err := url.Parse(strings.TrimRight(src, "/") + "/" + name)
	if err != nil {
		return nil, err
	}
	// the downloaded file is executed, so it must not travel over plain http (except to this machine)
	if u.Scheme != "https" && u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" {
		return nil, errors.New("the update source must be https:// (or a folder)")
	}
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Get(u.String())
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("%s answered %s", u, resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBinary+1))
	if err == nil && len(b) > maxBinary {
		err = errors.New("that download is too large to be pry")
	}
	return b, err
}

// replaceExe swaps the file at exe for data. A running executable cannot be overwritten on Windows but can be renamed,
// so the old one is moved aside (exe+".old", removed on the next update); elsewhere a rename over it is atomic.
func replaceExe(exe string, data []byte) error {
	tmp := exe + ".new"
	if err := os.WriteFile(tmp, data, 0o755); err != nil {
		return fmt.Errorf("cannot write next to %s (%v); run this from an administrator terminal if pry is installed for all users", exe, err)
	}
	if runtime.GOOS != "windows" {
		return os.Rename(tmp, exe)
	}
	os.Remove(exe + ".old")
	if err := os.Rename(exe, exe+".old"); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Rename(exe+".old", exe) // put the working one back
		return err
	}
	return nil
}

// versionOf runs a candidate binary to prove it works and learn its version.
func versionOf(path string) (string, error) {
	out, err := exec.Command(path, "version").Output()
	v := strings.TrimSpace(string(out))
	if err != nil || !strings.HasPrefix(v, "pry ") {
		return "", errors.New("the downloaded file does not run as pry")
	}
	return strings.TrimPrefix(v, "pry "), nil
}

func cmdUpdate() error {
	src := updateSource()
	if src == "" {
		return errors.New("no update source yet: pry config update-source <folder with the built binaries | https://where-you-host-them>")
	}
	data, err := fetchBinary(src, binaryName())
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if p, err := filepath.EvalSymlinks(exe); err == nil {
		exe = p
	}
	cur, err := os.ReadFile(exe)
	if err != nil {
		return err
	}
	if sha256.Sum256(cur) == sha256.Sum256(data) {
		fmt.Printf("%s already up to date %s\n", green("✔"), dim("(pry "+version+")"))
		return nil
	}
	// prove the new file runs before it replaces anything
	probe := exe + ".probe"
	if err := os.WriteFile(probe, data, 0o755); err != nil {
		return fmt.Errorf("cannot write next to %s (%v); run this from an administrator terminal if pry is installed for all users", exe, err)
	}
	nv, err := versionOf(probe)
	os.Remove(probe)
	if err != nil {
		return err
	}
	if err := replaceExe(exe, data); err != nil {
		return err
	}
	fmt.Printf("%s updated pry %s -> %s %s\n", green("✔"), version, bold(nv), dim("("+exe+")"))
	fmt.Println(dim("  already-running servers keep the old version until restarted: pry server --stop, then pry server"))
	return nil
}
