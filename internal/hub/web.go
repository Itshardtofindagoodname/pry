package hub

import (
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"

	"github.com/klauspost/compress/gzhttp"
)

//go:embed all:web
var webFS embed.FS

// webHandler serves the embedded single-page app; unknown paths fall back to index.html.
func webHandler() http.Handler {
	sub, _ := fs.Sub(webFS, "web")
	files := http.FileServer(http.FS(sub))
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// your own server is a private tool, not a website: search engines are asked to stay away (the free deployment is the public one)
		w.Header().Set("X-Robots-Tag", "noindex, nofollow")
		if r.URL.Path == "/robots.txt" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Write([]byte("User-agent: *\nDisallow: /\n"))
			return
		}
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p != "" {
			if _, err := fs.Stat(sub, p); err != nil {
				r.URL.Path = "/"
			}
		}
		w.Header().Set("Cache-Control", "no-cache")
		if strings.HasPrefix(p, "chunks/") || strings.HasPrefix(p, "fonts/") { // file names carry a hash or a version: they never change
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if p == "" || strings.HasSuffix(p, ".html") || r.URL.Path == "/" {
			w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
		}
		files.ServeHTTP(w, r)
	})
	return gzhttp.GzipHandler(h)
}
