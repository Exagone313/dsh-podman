// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// Package workdir validates a requested process working directory before a
// command is spawned, so a missing directory is not reported as a missing
// executable by fork/exec.
package workdir

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
)

// Error reports an unusable process working directory.
type Error struct {
	Path   string
	Reason string
}

func (e *Error) Error() string {
	return fmt.Sprintf("workdir %q %s", e.Path, e.Reason)
}

// Is reports whether err is a working-directory validation error.
func Is(err error) bool {
	var target *Error
	return errors.As(err, &target)
}

// Validate checks that cwd names a directory. An empty cwd is valid: the child
// then inherits the agent's working directory.
func Validate(cwd string) error {
	if cwd == "" {
		return nil
	}
	info, err := os.Stat(cwd)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return &Error{Path: cwd, Reason: "does not exist"}
		}
		return &Error{Path: cwd, Reason: "is not accessible"}
	}
	if !info.IsDir() {
		return &Error{Path: cwd, Reason: "is not a directory"}
	}
	return nil
}
