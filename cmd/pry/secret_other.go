//go:build !windows

package main

import "errors"

// Elsewhere the config file is kept private to you (mode 0600, in a folder only you can open) and holds the token as is.
func seal(plain string) (string, error) { return plain, nil }

func unseal(s string) (string, error) {
	return "", errors.New("this saved token was sealed on Windows and cannot be opened here: pry connect <url> <token>")
}
