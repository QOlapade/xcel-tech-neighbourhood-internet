# Xcel Tech — rlm_rest bridge to the app (installed as mods-enabled/xcel_rest).
#   authorize : 200 + {"reply:Session-Timeout": ..} -> ok | 401 + {"reply:Reply-Message": ..} -> reject
#   accounting: 204 -> ok | 500 -> fail (no Accounting-Response, the NAS retransmits)
# The app listens on 127.0.0.1:3000 in the same container; never point this at Caddy.
rest xcel_rest {
	tls {
	}
	connect_uri = "http://127.0.0.1:3000"

	authorize {
		uri = "${..connect_uri}/api/internal/radius/authorize"
		method = 'post'
		body = 'json'
		tls = ${..tls}
		timeout = 3
	}
	accounting {
		uri = "${..connect_uri}/api/internal/radius/accounting"
		method = 'post'
		body = 'json'
		tls = ${..tls}
		timeout = 3
	}

	pool {
		start = 1
		min = 1
		max = 8
		spare = 2
		uses = 0
		retry_delay = 30
		lifetime = 0
		idle_timeout = 60
	}
}
