//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func isAdmin() bool { return windows.GetCurrentProcessToken().IsElevated() }

// relaunchElevated re-runs this exe through the UAC prompt.
func relaunchElevated(args []string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cwd, _ := os.Getwd()
	verb, _ := syscall.UTF16PtrFromString("runas")
	file, _ := syscall.UTF16PtrFromString(exe)
	params, _ := syscall.UTF16PtrFromString(strings.Join(quoteArgs(args), " "))
	dir, _ := syscall.UTF16PtrFromString(cwd)
	return windows.ShellExecute(0, verb, file, params, dir, windows.SW_NORMAL)
}

func quoteArgs(a []string) []string {
	out := make([]string, len(a))
	for i, s := range a {
		out[i] = syscall.EscapeArg(s)
	}
	return out
}

// attachParentConsole lets the GUI-subsystem exe print when started from a terminal (silent installs).
func attachParentConsole() {
	k := syscall.NewLazyDLL("kernel32.dll")
	if r, _, _ := k.NewProc("AttachConsole").Call(^uintptr(0)); r == 0 {
		return
	}
	if f, err := os.OpenFile("CONOUT$", os.O_WRONLY, 0); err == nil {
		os.Stdout, os.Stderr = f, f
	}
}

const (
	sysEnvKey  = `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`
	userEnvKey = `Environment`
	uninstKey  = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Pry`
)

func envKey(system bool) (registry.Key, error) {
	if system {
		return registry.OpenKey(registry.LOCAL_MACHINE, sysEnvKey, registry.QUERY_VALUE|registry.SET_VALUE)
	}
	return registry.OpenKey(registry.CURRENT_USER, userEnvKey, registry.QUERY_VALUE|registry.SET_VALUE)
}

func splitPath(p string) []string {
	var out []string
	for _, s := range strings.Split(p, ";") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func samePath(a, b string) bool {
	return strings.EqualFold(strings.TrimRight(filepath.Clean(a), `\`), strings.TrimRight(filepath.Clean(b), `\`))
}

// addToPath appends dir to the persistent PATH (system or user) and tells running apps.
func addToPath(dir string, system bool) error {
	k, err := envKey(system)
	if err != nil {
		return err
	}
	defer k.Close()
	cur, typ, err := k.GetStringValue("Path")
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	for _, p := range splitPath(cur) {
		if samePath(p, dir) {
			return nil
		}
	}
	next := strings.TrimRight(cur, ";")
	if next != "" {
		next += ";"
	}
	next += dir
	if typ == registry.SZ {
		err = k.SetStringValue("Path", next)
	} else {
		err = k.SetExpandStringValue("Path", next)
	}
	if err != nil {
		return err
	}
	broadcastEnvChange()
	return nil
}

func removeFromPath(dir string, system bool) error {
	k, err := envKey(system)
	if err != nil {
		return nil
	}
	defer k.Close()
	cur, typ, err := k.GetStringValue("Path")
	if err != nil {
		return nil
	}
	var keep []string
	for _, p := range splitPath(cur) {
		if !samePath(p, dir) {
			keep = append(keep, p)
		}
	}
	next := strings.Join(keep, ";")
	if typ == registry.SZ {
		err = k.SetStringValue("Path", next)
	} else {
		err = k.SetExpandStringValue("Path", next)
	}
	broadcastEnvChange()
	return err
}

func broadcastEnvChange() {
	u := syscall.NewLazyDLL("user32.dll").NewProc("SendMessageTimeoutW")
	env, _ := syscall.UTF16PtrFromString("Environment")
	var res uintptr
	// HWND_BROADCAST, WM_SETTINGCHANGE, 0, "Environment", SMTO_ABORTIFHUNG, 3000ms
	u.Call(0xffff, 0x001A, 0, uintptr(unsafe.Pointer(env)), 0x0002, 3000, uintptr(unsafe.Pointer(&res)))
}

func registerUninstall(dir string, system bool, version string, sizeKB uint32) error {
	root := registry.CURRENT_USER
	if system {
		root = registry.LOCAL_MACHINE
	}
	k, _, err := registry.CreateKey(root, uninstKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	setup := filepath.Join(dir, "pry-setup.exe")
	for n, v := range map[string]string{
		"DisplayName": "Pry", "DisplayVersion": version, "Publisher": "Pry", "InstallLocation": dir,
		"UninstallString": `"` + setup + `" --uninstall`, "DisplayIcon": filepath.Join(dir, "pry.exe"),
	} {
		if err := k.SetStringValue(n, v); err != nil {
			return err
		}
	}
	k.SetDWordValue("NoModify", 1)
	k.SetDWordValue("NoRepair", 1)
	k.SetDWordValue("EstimatedSize", sizeKB)
	return nil
}

func unregisterUninstall() {
	registry.DeleteKey(registry.LOCAL_MACHINE, uninstKey)
	registry.DeleteKey(registry.CURRENT_USER, uninstKey)
}

func psQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

func runPS(script string) (string, error) {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func makeShortcut(lnk, target, args, workDir, desc string) error {
	os.MkdirAll(filepath.Dir(lnk), 0o755)
	script := fmt.Sprintf(`$s=(New-Object -ComObject WScript.Shell).CreateShortcut(%s);$s.TargetPath=%s;$s.Arguments=%s;$s.WorkingDirectory=%s;$s.Description=%s;$s.IconLocation=%s;$s.Save()`,
		psQuote(lnk), psQuote(target), psQuote(args), psQuote(workDir), psQuote(desc), psQuote(target))
	_, err := runPS(script)
	return err
}

// pickFolder shows the standard Windows folder dialog (always on top of the installer window).
func pickFolder(start string) (string, error) {
	script := `Add-Type -AssemblyName System.Windows.Forms;
$o=New-Object System.Windows.Forms.Form;$o.TopMost=$true;$o.ShowInTaskbar=$false;$o.StartPosition='CenterScreen';$o.Width=1;$o.Height=1;$o.Opacity=0;$o.Show();
$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='Choose where to install Pry';$d.ShowNewFolderButton=$true;
if(Test-Path ` + psQuote(start) + `){$d.SelectedPath=` + psQuote(start) + `};
if($d.ShowDialog($o) -eq 'OK'){[Console]::Out.Write($d.SelectedPath)};$o.Close()`
	return runPS(script)
}

func findBrowser() (path string, kind string) {
	pf86 := os.Getenv("ProgramFiles(x86)")
	pf := os.Getenv("ProgramFiles")
	local := os.Getenv("LOCALAPPDATA")
	cands := []struct{ p, k string }{
		{filepath.Join(pf86, `Microsoft\Edge\Application\msedge.exe`), "edge"},
		{filepath.Join(pf, `Microsoft\Edge\Application\msedge.exe`), "edge"},
		{filepath.Join(pf, `Google\Chrome\Application\chrome.exe`), "chrome"},
		{filepath.Join(pf86, `Google\Chrome\Application\chrome.exe`), "chrome"},
		{filepath.Join(local, `Google\Chrome\Application\chrome.exe`), "chrome"},
	}
	for _, c := range cands {
		if c.p != "" {
			if _, err := os.Stat(c.p); err == nil {
				return c.p, c.k
			}
		}
	}
	return "", ""
}

func openURL(url string) {
	exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
}

func detached(cmd *exec.Cmd) *exec.Cmd {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000008 | 0x00000200} // DETACHED_PROCESS | NEW_PROCESS_GROUP
	return cmd
}
