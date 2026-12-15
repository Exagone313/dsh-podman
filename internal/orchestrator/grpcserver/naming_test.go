// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

package grpcserver

import (
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestValidateUserContainerNameDoesNotEchoInvalidNames(t *testing.T) {
	for _, tc := range []struct {
		name string
		want string
	}{
		{name: "Bad Name", want: "invalid container name"},
		{name: "../escape", want: "invalid container name"},
		{name: "ptc", want: "this container name is reserved for the PTC container"},
	} {
		err := validateUserContainerName(tc.name)
		if status.Code(err) != codes.InvalidArgument {
			t.Errorf("validateUserContainerName(%q) code = %v, want InvalidArgument", tc.name, status.Code(err))
			continue
		}
		message := status.Convert(err).Message()
		if message != tc.want {
			t.Errorf("validateUserContainerName(%q) message = %q, want %q", tc.name, message, tc.want)
		}
		if strings.Contains(message, tc.name) {
			t.Errorf("validateUserContainerName(%q) echoed the passed name in %q", tc.name, message)
		}
	}
	for _, valid := range []string{"", "default", "web", "api-2"} {
		if err := validateUserContainerName(valid); err != nil {
			t.Errorf("validateUserContainerName(%q) = %v, want nil", valid, err)
		}
	}
}
