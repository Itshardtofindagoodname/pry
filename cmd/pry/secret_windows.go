//go:build windows

package main

import (
	"encoding/base64"
	"errors"
	"syscall"
	"unsafe"
)

// Your saved tokens are sealed with Windows' own per-user encryption (DPAPI): the file is useless to anyone who copies it
// (another account, another computer), and Windows opens it for you without a password.
type dataBlob struct {
	n uint32
	p *byte
}

var (
	crypt32   = syscall.NewLazyDLL("crypt32.dll")
	kernel32  = syscall.NewLazyDLL("kernel32.dll")
	protect   = crypt32.NewProc("CryptProtectData")
	unprotect = crypt32.NewProc("CryptUnprotectData")
	localFree = kernel32.NewProc("LocalFree")
	entropy   = []byte("pry-config-v1")
)

func blobOf(b []byte) *dataBlob {
	if len(b) == 0 {
		return &dataBlob{}
	}
	return &dataBlob{uint32(len(b)), &b[0]}
}

func (d *dataBlob) take() []byte {
	out := make([]byte, d.n)
	if d.n > 0 {
		copy(out, unsafe.Slice(d.p, d.n))
	}
	localFree.Call(uintptr(unsafe.Pointer(d.p)))
	return out
}

func seal(plain string) (string, error) {
	var out dataBlob
	in, ent := blobOf([]byte(plain)), blobOf(entropy)
	if r, _, err := protect.Call(uintptr(unsafe.Pointer(in)), 0, uintptr(unsafe.Pointer(ent)), 0, 0, 0x1, uintptr(unsafe.Pointer(&out))); r == 0 {
		return "", err
	}
	return "dpapi:" + base64.StdEncoding.EncodeToString(out.take()), nil
}

func unseal(s string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(s[len("dpapi:"):])
	if err != nil {
		return "", err
	}
	var out dataBlob
	in, ent := blobOf(raw), blobOf(entropy)
	if r, _, _ := unprotect.Call(uintptr(unsafe.Pointer(in)), 0, uintptr(unsafe.Pointer(ent)), 0, 0, 0x1, uintptr(unsafe.Pointer(&out))); r == 0 {
		return "", errors.New("this saved token was sealed by another Windows account or computer")
	}
	return string(out.take()), nil
}
