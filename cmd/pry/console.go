package main

import (
	"os"
	"strings"
)

var useColor bool

func colorize(code, s string) string {
	if !useColor || s == "" {
		return s
	}
	return "\x1b[" + code + "m" + s + "\x1b[0m"
}

func bold(s string) string   { return colorize("1", s) }
func dim(s string) string    { return colorize("2", s) }
func red(s string) string    { return colorize("31", s) }
func green(s string) string  { return colorize("32", s) }
func yellow(s string) string { return colorize("33", s) }
func cyan(s string) string   { return colorize("36", s) }
func accent(s string) string { return colorize("38;5;141", s) }

func isTerminal(f *os.File) bool {
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

func initConsole() {
	enableVT()
	useColor = isTerminal(os.Stdout) && os.Getenv("NO_COLOR") == "" && !strings.EqualFold(os.Getenv("TERM"), "dumb")
}
