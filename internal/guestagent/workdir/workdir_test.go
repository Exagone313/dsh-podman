// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

package workdir

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestValidateEmpty(t *testing.T) {
	if err := Validate(""); err != nil {
		t.Fatalf("empty cwd must be valid, got %v", err)
	}
}

func TestValidateDirectory(t *testing.T) {
	if err := Validate(t.TempDir()); err != nil {
		t.Fatalf("existing directory must be valid, got %v", err)
	}
}

func TestValidateMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing")
	err := Validate(path)
	if err == nil {
		t.Fatal("missing directory must be refused")
	}
	if !Is(err) {
		t.Fatalf("missing directory must be a workdir error, got %T", err)
	}
	want := `workdir "` + path + `" does not exist`
	if err.Error() != want {
		t.Fatalf("message = %q, want %q", err.Error(), want)
	}
}

func TestValidateFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := Validate(path)
	if err == nil {
		t.Fatal("regular file must be refused")
	}
	if !Is(err) {
		t.Fatalf("regular file must be a workdir error, got %T", err)
	}
	want := `workdir "` + path + `" is not a directory`
	if err.Error() != want {
		t.Fatalf("message = %q, want %q", err.Error(), want)
	}
}

func TestIsFalseForOtherErrors(t *testing.T) {
	if Is(errors.New("other")) {
		t.Fatal("unrelated error must not report as a workdir error")
	}
}
