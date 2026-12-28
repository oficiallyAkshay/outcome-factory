The engine reads the HTTP status of a failure in one place, so a refused call now counts as refused whether the text says "returned error: 403", "HTTP/2.0 403" or "answered 403".
