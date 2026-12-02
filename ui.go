package main

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
)

// The React app in web/ builds into web/dist. `task build` runs that first.
//
//go:embed all:web/dist
var webDist embed.FS

// prSource gives the PR list. With refresh, it polls GitHub now.
type prSource func(ctx context.Context, includeIdle, refresh bool) (PRList, error)

// startUI serves the web UI on 127.0.0.1 in the background and returns its URL.
// The page talks only to this server, never to GitHub.
func startUI(src prSource) (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	go func() {
		if err := http.Serve(ln, uiHandler(ln.Addr().String(), src)); err != nil {
			slog.Warn("serve ui", "err", err)
		}
	}()
	return uiURL(ln), nil
}

func uiURL(ln net.Listener) string {
	return fmt.Sprintf("http://%s/", ln.Addr())
}

func uiHandler(host string, src prSource) http.Handler {
	dist, _ := fs.Sub(webDist, "web/dist")
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(dist))
	mux.HandleFunc("GET /api/prs", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		out, err := src(r.Context(), q.Get("idle") == "1", q.Get("refresh") == "1")
		if err != nil {
			slog.Warn("list prs", "err", err)
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	})
	// Refuse other hosts, so a web page cannot read your PRs by DNS rebinding.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
