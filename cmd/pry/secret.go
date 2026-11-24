package main

import (
	"fmt"
	"os"
	"strings"
)

// Read-only: builds 1.x of this change sealed saved tokens with DPAPI. They are opened here and written back as plain text.
const sealedPrefix = "dpapi:"

// opened turns what is on disk back into the token. A token that cannot be opened is dropped, with a hint.
func opened(stored, what string) string {
	if !strings.HasPrefix(stored, sealedPrefix) {
		return stored
	}
	t, err := unseal(stored)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pry: %s: %v\n", what, err)
		return ""
	}
	return t
}
