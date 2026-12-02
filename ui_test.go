package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestUIRefusesOtherHosts(t *testing.T) {
	h := uiHandler("127.0.0.1:1234", nil)
	for host, want := range map[string]int{
		"127.0.0.1:1234":    http.StatusOK,
		"evil.example:1234": http.StatusForbidden,
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("host %s: status %d, want %d", host, w.Code, want)
		}
	}
}
