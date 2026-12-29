import { tokenizeSegment } from "./shellWords";

/**
 * How one part of a command is read when it runs curl: whether the request carries something, and
 * whether everything it is sent to is this machine. The words are read the way curl reads them —
 * a short flag that takes a value takes the rest of its word, or the next word; a word of several
 * short flags ends at the first one that takes a value — because that is what decides which words
 * are addresses. This is a reading of the command's text, not a boundary.
 */

/**
 * The program's own name in a word. What the shell puts around a name says where the command runs,
 * not which program it is: `NAME=` in front (`alias.x='!curl'`), the signs that open a command
 * substitution, a group or a process substitution (`$(curl`, `` `curl ``, `(curl`, `<(`, `>(`), a `&`
 * that ended the command before it, and the signs that close it (`curl)`). Until 2026-12-14 only a
 * word that was exactly `curl` was curl, and the same request written inside `$(…)` asked for nothing.
 */
function programOf(token: string): string {
  return token
    .replace(/^[A-Za-z_][\w.-]*=/, "")
    .replace(/^[`$({<!&>]+/, "")
    .replace(/[})`]+$/, "");
}

/** The program itself, or a path ending in it. */
const PROGRAM = /(?:^|\/)curl$/i;
const isCurl = (token: string): boolean => PROGRAM.test(programOf(token));

/** This machine, as an address is written for it. */
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
const isLoopbackHost = (host: string): boolean => LOOPBACK_HOSTS.includes(host.toLowerCase());
/** The same as one pattern names it, where a pattern has to be a single expression. */
export const LOOPBACK_HOST_PATTERN = "(?:localhost|127\\.0\\.0\\.1|\\[::1\\])";

/**
 * curl's short flags that take no value, so they share a word with a flag that does: `-sd`,
 * `-sSfL`, `-fLT file`. A flag that takes a value ends the word — what follows is its value, and
 * its first letter says which flag it is (`-T~/.ssh/id_rsa` uploads that file). Both lists are what
 * `curl --help all` says (8.14.1), not what the letters look like they mean. Until 2026-12-14 `-B`
 * and `-I` were missing here and a `5` curl does not have was in.
 */
const SHORT_FLAGS_WITHOUT_VALUE = ":#012346BGIJLMNORSVZafgijklnpqsv";

/** The flags a word of short flags carries, up to the first one that takes a value. */
function shortFlagsOf(token: string): string {
  let flags = "";
  for (const letter of token.slice(1)) {
    if (!SHORT_FLAGS_WITHOUT_VALUE.includes(letter)) break;
    flags += letter;
  }
  return flags;
}

/**
 * curl's long flags that take no value (`curl --help all`, 8.14.1), and three the help does not
 * list and curl still takes: `--include` is `--show-headers`, the two `--ftp-ssl…` are `--ssl-reqd`.
 * Until 2026-12-14 `--include` was missing, and with a body beside it the address after it was
 * taken for its value.
 */
const LONG_FLAGS_WITHOUT_VALUE = new Set(
  (
    "--anyauth --append --basic --ca-native --cert-status --compressed --compressed-ssh --create-dirs --crlf --digest " +
    "--disable --disable-eprt --disable-epsv --disallow-username-in-url --doh-cert-status --doh-insecure --dump-ca-embed " +
    "--fail --fail-early --fail-with-body --false-start --form-escape --ftp-create-dirs --ftp-pasv --ftp-pret " +
    "--ftp-skip-pasv-ip --ftp-ssl --ftp-ssl-ccc --ftp-ssl-control --ftp-ssl-reqd --get --globoff --haproxy-protocol " +
    "--head --http0.9 --http1.0 --http1.1 --http2 --http2-prior-knowledge --http3 --http3-only --ignore-content-length " +
    "--include --insecure --ipv4 --ipv6 --junk-session-cookies --list-only --location --location-trusted " +
    "--mail-rcpt-allowfails --manual --metalink --mptcp --negotiate --netrc --netrc-optional --next --no-alpn --no-buffer " +
    "--no-clobber --no-keepalive --no-npn --no-progress-meter --no-sessionid --ntlm --ntlm-wb --parallel " +
    "--parallel-immediate --path-as-is --post301 --post302 --post303 --progress-bar --proxy-anyauth --proxy-basic " +
    "--proxy-ca-native --proxy-digest --proxy-http2 --proxy-insecure --proxy-negotiate --proxy-ntlm " +
    "--proxy-ssl-allow-beast --proxy-ssl-auto-client-cert --proxy-tlsv1 --proxytunnel --raw --remote-header-name " +
    "--remote-name --remote-name-all --remote-time --remove-on-error --retry-all-errors --retry-connrefused --sasl-ir " +
    "--show-error --show-headers --silent --skip-existing --socks5-basic --socks5-gssapi --socks5-gssapi-nec --ssl " +
    "--ssl-allow-beast --ssl-auto-client-cert --ssl-no-revoke --ssl-reqd --ssl-revoke-best-effort --sslv2 --sslv3 " +
    "--styled-output --suppress-connect-headers --tcp-fastopen --tcp-nodelay --tftp-no-options --tls-earlydata --tlsv1 " +
    "--tlsv1.0 --tlsv1.1 --tlsv1.2 --tlsv1.3 --tr-encoding --trace-ids --trace-time --use-ascii --verbose --version " +
    "--xattr"
  ).split(/\s+/),
);

/**
 * curl's long flags that take their value in the next word (`curl --help all`, 8.14.1), with
 * `--cainfo`, which the help does not list and curl still takes for `--cacert`. A long flag in
 * neither list is not known to take a value: the word after it may be an address, and when that
 * word is another machine's the request asks. Until 2026-12-14 the word was always taken for the
 * flag's value and never looked at.
 */
const LONG_FLAGS_WITH_VALUE = new Set(
  (
    "--abstract-unix-socket --alt-svc --aws-sigv4 --cacert --cainfo --capath --cert --cert-type --ciphers --config " +
    "--connect-timeout --connect-to --continue-at --cookie --cookie-jar --create-file-mode --crlfile --curves --data " +
    "--data-ascii --data-binary --data-raw --data-urlencode --delegation --dns-interface --dns-ipv4-addr --dns-ipv6-addr " +
    "--dns-servers --doh-url --dump-header --ech --egd-file --engine --etag-compare --etag-save --expect100-timeout " +
    "--form --form-string --ftp-account --ftp-alternative-to-user --ftp-method --ftp-port --ftp-ssl-ccc-mode " +
    "--happy-eyeballs-timeout-ms --haproxy-clientip --header --help --hostpubmd5 --hostpubsha256 --hsts --interface " +
    "--ip-tos --ipfs-gateway --json --keepalive-cnt --keepalive-time --key --key-type --krb --libcurl --limit-rate " +
    "--local-port --login-options --mail-auth --mail-from --mail-rcpt --max-filesize --max-redirs --max-time --netrc-file " +
    "--noproxy --oauth2-bearer --output --output-dir --parallel-max --pass --pinnedpubkey --preproxy --proto " +
    "--proto-default --proto-redir --proxy --proxy-cacert --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers " +
    "--proxy-crlfile --proxy-header --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name " +
    "--proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword --proxy-tlsuser --proxy-user --proxy1.0 --pubkey " +
    "--quote --random-file --range --referer --request --request-target --resolve --retry --retry-delay --retry-max-time " +
    "--sasl-authzid --service-name --sigalgs --socks4 --socks4a --socks5 --socks5-gssapi-service --socks5-hostname " +
    "--speed-limit --speed-time --ssl-sessions --stderr --telnet-option --tftp-blksize --time-cond --tls-max " +
    "--tls13-ciphers --tlsauthtype --tlspassword --tlsuser --trace --trace-ascii --trace-config --unix-socket " +
    "--upload-file --upload-flags --url --url-query --user --user-agent --variable --vlan-priority --write-out"
  ).split(/\s+/),
);

/** The verbs of a request that only reads. Any other verb changes what is at the address. */
const READING_VERB = /^(?:GET|HEAD|OPTIONS)$/i;

/** `--proxy` and its kinds. `-x` is read with the short flags, joined with flags that take no value (`-sx`) or with its value after it (`-xhttp://…`). */
const PROXY_LONG = /^--(?:proxy|proxy1\.0|preproxy|socks4|socks4a|socks5|socks5-hostname)$/;
/** `--resolve host:port:address` and `--connect-to host:port:host:port`: another address stands in for the written one. */
const MAPPING_LONG = /^--(?:resolve|connect-to)$/;
/** A proxy set for the one command, in front of it, or for every one after it: `https_proxy=… curl …`, `export ALL_PROXY=…`. */
const PROXY_ASSIGNMENT = /^(?:https?|all)_proxy=/i;

/**
 * A proxy is this machine's only when its address is written out in full: a scheme in front is
 * allowed; a user name, a path or a shell variable makes it unknowable.
 */
function isLoopbackEndpoint(raw: string): boolean {
  const value = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "");
  const match = /^(\[[0-9A-Fa-f:.]+\]|[^:/@]+)(?::\d{1,5})?$/.exec(value);
  return match !== null && isLoopbackHost(match[1]!);
}

/** Whether a part sets a proxy that is not this machine's. curl has no address it leaves a proxy for on its own. */
export function setsForeignProxy(tokens: readonly string[]): boolean {
  return tokens.some((token) => {
    const at = token.indexOf("=");
    return at !== -1 && PROXY_ASSIGNMENT.test(token) && !isLoopbackEndpoint(token.slice(at + 1));
  });
}

/** The address at the end of an entry, in brackets or bare; a port after it belongs to what stands in front (`--connect-to`). */
const TRAILING_ADDRESS = /(?:\[[0-9A-Fa-f:.]+\]|[^:,]+)(?::\d+)?$/;

/** Whether every address a `--resolve` / `--connect-to` stands in for the written one is this machine's. */
function mapsOnlyToLoopback(raw: string, connectTo: boolean): boolean {
  return raw.split(",").every((entry) => {
    const tail = entry.match(TRAILING_ADDRESS)?.[0] ?? "";
    // `--connect-to host:port:host:port` ends with the port; the address is the piece before it.
    const piece = connectTo && /:\d+$/.test(tail) ? (entry.slice(0, Math.max(0, entry.length - tail.length)).match(TRAILING_ADDRESS)?.[0] ?? "") : tail;
    return isLoopbackHost(piece);
  });
}

/**
 * A URL is loopback only when its port is knowable before the shell runs it. A shell variable in
 * the port position is not: it can expand to `user@evil.example:80`, which sends the request to
 * another host while the literal command still reads `127.0.0.1`. Such a command is treated as
 * outward — the model can write the port as a literal when it means a local service.
 */
function isPureLoopbackUrl(rawUrl: string): boolean {
  // curl cuts the address at the first `/`; a URL parser also cuts at a backslash. So what is after
  // the backslash is a user name to the parser and the host to curl.
  if (rawUrl.includes("\\")) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/** A word that is the address of another machine: with a scheme in front, or a host that is named in full and a port. */
const OTHER_MACHINE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:(?:\[[0-9A-Fa-f:.]+\]|[\w-]+(?:\.[\w-]+)+|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?)(?:[/?#]|$))/i;

/** Whether a word is the address of a machine that is not this one. */
function isOtherMachine(word: string): boolean {
  if (!OTHER_MACHINE.test(word)) return false;
  return !isPureLoopbackUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(word) ? word : `http://${word}`);
}

/** curl's own words from the word that names it on. That word may carry what stands after the name (`alias.x=!curl -d @f`). */
function curlWords(tokens: readonly string[], start: number): string[] {
  const stripped = tokens[start]!.replace(/^[A-Za-z_][\w.-]*=/, "").replace(/^[`$({<!&]+/, "");
  const space = stripped.indexOf(" ");
  return [...(space === -1 ? [] : tokenizeSegment(stripped.slice(space))), ...tokens.slice(start + 1)];
}

/**
 * Whether curl's words make a request that carries something: a data, form or upload flag, options
 * read from a file the command does not show, or a verb that is not a reading one. Read flag by
 * flag, as curl reads them: in a word of short flags the first one that takes a value takes the
 * rest of the word — `-T~/.ssh/id_rsa` uploads that file and `-d$PAYLOAD` sends what the variable
 * holds, and until 2026-12-14 a value that did not start like one was not read as a value at all.
 * `-G` puts what `-d` holds into the address instead, so in the same request it carries nothing.
 * Short flags are case-sensitive: `-d` sends data and `-D` saves the response headers to a file.
 */
function carries(words: readonly string[]): boolean {
  let get = false;
  let data = false;
  let other = false;
  // What the request so far carries. `--next` starts a request of its own with options of its own.
  const settled = (): boolean => other || (data && !get);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "--") return settled();
    if (word === "--next") {
      if (settled()) return true;
      get = data = other = false;
      continue;
    }
    if (word.startsWith("--")) {
      const name = word.slice(2).split("=")[0]!;
      if (name === "get") get = true;
      else if (name.startsWith("data")) data = true;
      else if (name === "request") {
        const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : (words[i + 1] ?? "");
        if (!READING_VERB.test(value)) other = true;
      } else if (/^(?:form|form-string|upload-file|json|config|mail-from|mail-rcpt)$/.test(name)) other = true;
      continue;
    }
    if (word.length > 1 && word.startsWith("-")) {
      const flags = shortFlagsOf(word);
      const rest = word.slice(1 + flags.length);
      if (flags.includes("G")) get = true;
      const letter = rest[0];
      if (letter === "d") data = true;
      else if (letter !== undefined && "FTK".includes(letter)) other = true;
      else if (letter === "X" && !READING_VERB.test(rest.length > 1 ? rest.slice(1) : (words[i + 1] ?? ""))) other = true;
    }
  }
  return settled();
}

/** Whether every address this curl sends anything to is written out as this machine's own. */
function sendsOnlyToLoopback(before: readonly string[], words: readonly string[]): boolean {
  // A proxy set in front of the command (`http_proxy=… curl …`); one set in an earlier part is read by the caller.
  if (setsForeignProxy(before)) return false;

  const targets: string[] = [];
  let followsRedirects = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "") continue;
    if (word === "--") {
      targets.push(...words.slice(i + 1));
      break;
    }
    if (word.startsWith("--url=")) {
      targets.push(word.slice("--url=".length));
      continue;
    }
    if (word === "--url") {
      targets.push(words[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (word.startsWith("--")) {
      const at = word.indexOf("=");
      const name = at === -1 ? word : word.slice(0, at);
      const attached = at === -1 ? null : word.slice(at + 1);
      if (name === "--location" || name === "--location-trusted") followsRedirects = true;
      // `-K file` / `--config file`: the options come from a file, and where they send the request is not on this line.
      // A name is looked up somewhere else for `--doh-url` and `--dns-servers`, and that place is not written out.
      if (name === "--config" || name === "--doh-url" || name === "--dns-servers") return false;
      // Where the request goes is these flags' own value, and a loopback address next to them says
      // nothing until that value is read too.
      if (PROXY_LONG.test(name) || MAPPING_LONG.test(name)) {
        const value = attached ?? words[i + 1] ?? "";
        if (attached === null) i += 1;
        const staysLocal = MAPPING_LONG.test(name) ? mapsOnlyToLoopback(value, name === "--connect-to") : isLoopbackEndpoint(value);
        if (!staysLocal) return false;
        continue;
      }
      // A flag of the list that takes none was given one: not a spelling curl is read by here.
      if (LONG_FLAGS_WITHOUT_VALUE.has(name)) {
        if (at !== -1) return false;
        continue;
      }
      // A flag neither list names takes the next word or none of it. The help does not list every
      // flag curl takes (`--include`, `--cainfo`): the next word is read as its value, unless it is
      // the address of another machine — then the flag may take none, and that address is a target.
      if (!LONG_FLAGS_WITH_VALUE.has(name)) {
        if (at === -1 && isOtherMachine(words[i + 1] ?? "")) return false;
        if (at === -1) i += 1;
        continue;
      }
      if (at === -1) i += 1;
      continue;
    }
    if (word.length > 1 && word.startsWith("-")) {
      const flags = shortFlagsOf(word);
      const rest = word.slice(1 + flags.length);
      if (flags.includes("L")) followsRedirects = true;
      if (rest[0] === "K") return false;
      if (rest[0] === "x") {
        const attached = rest.length > 1 ? rest.slice(1) : null;
        const value = attached ?? words[i + 1] ?? "";
        if (attached === null) i += 1;
        if (!isLoopbackEndpoint(value)) return false;
        continue;
      }
      // The first flag that takes a value takes the rest of the word, or the word after it.
      if (rest.length === 1) i += 1;
      continue;
    }
    // The shell's own redirection (`> out`, `2>&1`, `&>/dev/null`) and a `&` that leaves the command
    // running are not addresses. Until 2026-12-14 each was read as one.
    if (/^(?:\d*[<>]|&>>?)/.test(word)) {
      if (/^(?:\d*[<>]|&>>?)$/.test(word)) i += 1;
      continue;
    }
    if (word === "&") continue;
    targets.push(word);
  }

  if (targets.length === 0) return false;
  // A request that carries something and follows redirects may carry it to wherever they lead.
  if (followsRedirects) return false;
  return targets.every((raw) => isPureLoopbackUrl(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`));
}

/**
 * A curl that sends a body or names a writing verb, to anywhere but a loopback address written out in
 * full. The body is named from curl's own words on, not from the part: `-d` before the word `curl`
 * is another program's flag (`ls -ld /usr/bin/curl`).
 *
 * `forms` is one part as written, then with quotes taken off for each shell that reads it again.
 * The addresses are read from the first form in which curl is a word, as that shell gives them.
 * Until 2026-12-14 they were read from every form, and a quoted value with a space in it
 * (`-H 'Content-Type: application/json'`) came apart into a word that was taken for an address on
 * another machine.
 *
 * `proxyEarlier`: a proxy that is not this machine's was set in an earlier part of the command
 * (`export https_proxy=…; curl …`). Until 2026-12-14 only one written in front of curl itself was read.
 */
export function isCurlMutation(forms: readonly string[], proxyEarlier = false): boolean {
  const first = forms.findIndex((form) => tokenizeSegment(form).some(isCurl));
  if (first < 0) return false;
  const tokens = tokenizeSegment(forms[first]!);
  const start = tokens.findIndex(isCurl);
  const words = curlWords(tokens, start);
  if (!carries(words)) return false;
  if (proxyEarlier) return true;
  return !sendsOnlyToLoopback(tokens.slice(0, start), words);
}
