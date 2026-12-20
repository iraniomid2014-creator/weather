<?php
/*
 * Skyview data relay (PHP).
 *
 * A small, locked-down gateway that sits on the SAME site as the app and fetches the weather for it, so that a visitor whose
 * internet line cannot reach the foreign weather services still gets the forecast through the site. It is not a general proxy:
 *   - only five fixed services can be reached (forecast, air quality, place search, and two OpenStreetMap lookups);
 *   - every parameter is checked against a strict list before anything is sent;
 *   - answers are kept for a few minutes (or hours) so the services are asked far less often, and an old copy is served
 *     when a service is down;
 *   - each visitor address and the relay as a whole have a request budget.
 *
 * Needs PHP 7.4 or newer. The curl extension is used when present; otherwise PHP's own streams (allow_url_fopen).
 * Nothing needs to be configured: upload this folder as it is and put its address in js/config.js. To change a default, copy
 * relay.config.example.php to relay.config.php and edit that.
 *
 * Open  <this file>?s=check  in a browser to see whether the relay can reach the services from this server.
 */
declare(strict_types=1);

@ini_set('display_errors', '0'); // a warning must never end up inside the JSON a visitor receives; it goes to the server's error log

$DEFAULTS = [
    // where each service really lives (change only to point at a mirror or your own copy)
    'upstream' => [
        'forecast' => 'https://api.open-meteo.com/v1/forecast',
        'air'      => 'https://air-quality-api.open-meteo.com/v1/air-quality',
        'geocode'  => 'https://geocoding-api.open-meteo.com/v1/search',
        'reverse'  => 'https://nominatim.openstreetmap.org/reverse',
        'world'    => 'https://nominatim.openstreetmap.org/search',
    ],
    // seconds a stored answer is used as is / how long an old one may still be served when the service fails
    'ttl'   => ['forecast' => 300, 'air' => 1800, 'geocode' => 86400, 'reverse' => 604800, 'world' => 604800],
    'stale' => ['forecast' => 43200, 'air' => 43200, 'geocode' => 2592000, 'reverse' => 2592000, 'world' => 2592000],
    'timeout'           => 8,     // seconds to wait for a service
    'rate_per_min'      => 240,   // per visitor address; only answers that need a service count
    'nominatim_per_min' => 30,    // per visitor address, for the two OpenStreetMap lookups
    'upstream_per_min'  => 500,   // all visitors together, for the Open-Meteo services (their free limit is 600)
    'nominatim_gap_ms'  => 1100,  // OpenStreetMap allows one request per second for the whole application
    'max_body'          => 3000000,
    'check_cache'       => 15,    // seconds the result of ?s=check is reused
    'cors_origins'      => [],    // other sites that may call this relay from a browser, e.g. ['https://weather.example.com']
    'contact'           => '',    // e-mail or address shown to the services in the User-Agent (OpenStreetMap asks for it)
    'ip_header'         => '',    // behind a CDN set e.g. 'HTTP_X_FORWARDED_FOR' so visitors are told apart (leave empty otherwise)
    'cache_dir'         => '',    // empty: a folder in the system temp directory
];

$cfg = $DEFAULTS;
$cfgFile = __DIR__ . '/relay.config.php';
if (is_file($cfgFile)) {
    $user = include $cfgFile;
    if (is_array($user)) {
        foreach ($user as $k => $v) {
            if (!array_key_exists($k, $DEFAULTS)) continue;
            $cfg[$k] = is_array($DEFAULTS[$k]) && $k !== 'cors_origins' ? array_replace($DEFAULTS[$k], (array)$v) : $v;
        }
    }
}

/* ---------------------------------------------------------------- output */
function send_common(): void
{
    header_remove('X-Powered-By');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    header('X-Skyview-Relay: 1');
}

function cors(array $cfg): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '' && in_array($origin, $cfg['cors_origins'], true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
        header('Access-Control-Expose-Headers: Age, X-Skyview-Cache');
    }
}

function finish(array $cfg, int $status, string $body, array $headers = []): void
{
    send_common();
    cors($cfg);
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    foreach ($headers as $name => $value) header($name . ': ' . $value);
    echo $body;
    exit;
}

function fail(array $cfg, int $status, string $reason, array $headers = []): void
{
    finish($cfg, $status, json_encode(['error' => true, 'reason' => $reason]), ['Cache-Control' => 'no-store'] + $headers);
}

/* --------------------------------------------------------------- checking */
function ulen(string $s): int
{
    return function_exists('mb_strlen') ? mb_strlen($s, 'UTF-8') : (int)preg_match_all('/./su', $s);
}

/** Is $v acceptable for $rule? Rules are deliberately narrow. */
function value_ok(string $rule, string $v): bool
{
    switch ($rule) {
        case 'lat':   return preg_match('/^-?\d{1,2}(\.\d{1,6})?$/', $v) === 1 && abs((float)$v) <= 90;
        case 'lon':   return preg_match('/^-?\d{1,3}(\.\d{1,6})?$/', $v) === 1 && abs((float)$v) <= 180;
        case 'list':  return strlen($v) <= 1500 && preg_match('/^[A-Za-z0-9_]{1,60}(,[A-Za-z0-9_]{1,60}){0,59}$/', $v) === 1;
        case 'tz':    return preg_match('/^(auto|[A-Za-z0-9_+\-]{1,40}(\/[A-Za-z0-9_+\-]{1,40}){0,2})$/', $v) === 1;
        case 'lang':  return preg_match('/^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/', $v) === 1;
        case 'alang': return preg_match('/^[A-Za-z0-9,;=.\- ]{2,40}$/', $v) === 1;
        case 'flag':  return $v === '0' || $v === '1';
        case 'json':  return $v === 'json';
        case 'jsonv': return $v === 'json' || $v === 'jsonv2';
        case 'zoom':  return preg_match('/^\d{1,2}$/', $v) === 1 && (int)$v <= 18;
        case 'days':  return preg_match('/^\d{1,2}$/', $v) === 1 && (int)$v >= 1 && (int)$v <= 16;
        case 'hours': return preg_match('/^\d{1,3}$/', $v) === 1 && (int)$v >= 1 && (int)$v <= 384;
        case 'count': return preg_match('/^\d{1,3}$/', $v) === 1 && (int)$v >= 1 && (int)$v <= 100;
        case 'limit': return preg_match('/^\d{1,2}$/', $v) === 1 && (int)$v >= 1 && (int)$v <= 20;
        case 'model': return in_array($v, ['best_match', 'gem_global', 'ecmwf_ifs025', 'icon_seamless'], true);
        case 'name':  return text_ok($v, 100);
        case 'query': return text_ok($v, 200);
    }
    return false;
}

function text_ok(string $v, int $max): bool
{
    return preg_match('//u', $v) === 1 && preg_match('/[\x00-\x1F\x7F]/', $v) !== 1 && trim($v) !== '' && ulen($v) <= $max;
}

$SPEC = [
    'forecast' => ['need' => ['latitude', 'longitude'], 'allow' => ['latitude' => 'lat', 'longitude' => 'lon', 'current' => 'list', 'hourly' => 'list', 'daily' => 'list', 'timezone' => 'tz', 'forecast_days' => 'days', 'forecast_hours' => 'hours', 'models' => 'model']],
    'air'      => ['need' => ['latitude', 'longitude'], 'allow' => ['latitude' => 'lat', 'longitude' => 'lon', 'current' => 'list', 'hourly' => 'list', 'timezone' => 'tz', 'forecast_days' => 'days']],
    'geocode'  => ['need' => ['name'], 'allow' => ['name' => 'name', 'count' => 'count', 'language' => 'lang', 'format' => 'json']],
    'reverse'  => ['need' => ['lat', 'lon'], 'allow' => ['lat' => 'lat', 'lon' => 'lon', 'format' => 'jsonv', 'zoom' => 'zoom', 'addressdetails' => 'flag', 'accept-language' => 'alang']],
    'world'    => ['need' => ['q'], 'allow' => ['q' => 'query', 'format' => 'jsonv', 'limit' => 'limit', 'addressdetails' => 'flag', 'dedupe' => 'flag', 'accept-language' => 'alang']],
];
$NOMINATIM = ['reverse' => true, 'world' => true];

/* ------------------------------------------------------------------ files */
function cache_dir(array $cfg): string
{
    $candidates = [];
    if ($cfg['cache_dir'] !== '') $candidates[] = rtrim((string)$cfg['cache_dir'], '/\\');
    $candidates[] = rtrim(sys_get_temp_dir(), '/\\') . '/skyview-relay-' . substr(sha1(__DIR__), 0, 10);
    $candidates[] = __DIR__ . '/cache';
    foreach ($candidates as $dir) {
        if (!is_dir($dir)) @mkdir($dir, 0700, true);
        if (is_dir($dir) && is_writable($dir)) {
            if ($dir === __DIR__ . '/cache' && !is_file($dir . '/.htaccess')) @file_put_contents($dir . '/.htaccess', "Require all denied\nDeny from all\n");
            return $dir;
        }
    }
    return '';
}

function cache_read(string $dir, string $key): ?array
{
    if ($dir === '') return null;
    $raw = @file_get_contents($dir . '/' . $key . '.json');
    if ($raw === false) return null;
    $nl = strpos($raw, "\n");
    if ($nl === false) return null;
    $meta = json_decode(substr($raw, 0, $nl), true);
    if (!is_array($meta) || !isset($meta['t'])) return null;
    return ['t' => (int)$meta['t'], 'body' => substr($raw, $nl + 1)];
}

function cache_write(string $dir, string $key, string $body): void
{
    if ($dir === '') return;
    $tmp = $dir . '/' . $key . '.' . bin2hex(random_bytes(4)) . '.tmp';
    if (@file_put_contents($tmp, json_encode(['t' => time()]) . "\n" . $body, LOCK_EX) === false) return;
    if (!@rename($tmp, $dir . '/' . $key . '.json')) @unlink($tmp);
    if (random_int(1, 100) === 1) cache_sweep($dir);
}

/** Old files go: stored answers after 35 days, counters and leftovers after an hour. */
function cache_sweep(string $dir): void
{
    $now = time();
    foreach (@scandir($dir) ?: [] as $f) {
        if ($f === '.' || $f === '..' || $f === '.htaccess') continue;
        $p = $dir . '/' . $f;
        $age = $now - (int)@filemtime($p);
        if ((substr($f, -5) === '.json' && $f !== 'check.json' && $age > 35 * 86400) || ($age > 3600 && (strpos($f, 'rl-') === 0 || substr($f, -4) === '.tmp'))) @unlink($p);
    }
}

/** Counts this call in the current window and returns how many calls the window holds now. */
function bump(string $dir, string $name, int $windowSec): int
{
    if ($dir === '') return 0;
    $h = @fopen($dir . '/rl-' . sha1($name) . '-' . intdiv(time(), $windowSec), 'c+');
    if (!$h) return 0;
    flock($h, LOCK_EX);
    $n = (int)stream_get_contents($h) + 1;
    ftruncate($h, 0);
    rewind($h);
    fwrite($h, (string)$n);
    flock($h, LOCK_UN);
    fclose($h);
    return $n;
}

function visitor(array $cfg): string
{
    $ip = '';
    if ($cfg['ip_header'] !== '' && !empty($_SERVER[$cfg['ip_header']])) $ip = trim(explode(',', (string)$_SERVER[$cfg['ip_header']])[0]);
    if ($ip === '' || filter_var($ip, FILTER_VALIDATE_IP) === false) $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    return $ip;
}

/* ---------------------------------------------------------------- upstream */
function user_agent(array $cfg): string
{
    $host = preg_replace('/[^A-Za-z0-9.\-:]/', '', (string)($_SERVER['HTTP_HOST'] ?? 'localhost'));
    $contact = preg_replace('/[^\x20-\x7E]/', '', (string)$cfg['contact']);
    return 'SkyviewRelay/1.0 (+https://' . $host . ($contact !== '' ? '; ' . $contact : '') . ')';
}

/** @return array{status:int,body:string,timeout:bool,error:string,ms:int} status 0 = no answer at all */
function http_get(string $url, array $cfg): array
{
    $t0 = microtime(true);
    $timeout = (int)$cfg['timeout'];
    $max = (int)$cfg['max_body'];
    $ua = user_agent($cfg);
    $res = ['status' => 0, 'body' => '', 'timeout' => false, 'error' => '', 'ms' => 0];
    if (function_exists('curl_init')) {
        $buf = '';
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => min(5, $timeout),
            CURLOPT_TIMEOUT        => $timeout,
            CURLOPT_USERAGENT      => $ua,
            CURLOPT_HTTPHEADER     => ['Accept: application/json'],
            CURLOPT_ENCODING       => '',
            CURLOPT_PROTOCOLS      => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_WRITEFUNCTION  => function ($c, $data) use (&$buf, $max) {
                $buf .= $data;
                return strlen($buf) > $max ? 0 : strlen($data);
            },
        ]);
        curl_exec($ch);
        $errno = curl_errno($ch);
        $res['status'] = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $res['error'] = $errno ? curl_error($ch) : '';
        $res['timeout'] = $errno === 28;
        $res['body'] = $buf;
        curl_close($ch);
    } else {
        $ctx = stream_context_create(['http' => [
            'method' => 'GET', 'timeout' => $timeout, 'ignore_errors' => true, 'follow_location' => 0,
            'header' => "Accept: application/json\r\nUser-Agent: " . $ua . "\r\n",
        ]]);
        $body = @file_get_contents($url, false, $ctx, 0, $max + 1);
        if ($body === false || !isset($http_response_header[0]) || !preg_match('#^HTTP/\S+\s+(\d{3})#', $http_response_header[0], $m)) {
            $res['error'] = 'no answer';
            $res['timeout'] = (microtime(true) - $t0) >= $timeout * 0.95;
        } else {
            $res['status'] = (int)$m[1];
            $res['body'] = $body;
        }
    }
    if (strlen($res['body']) > $max) {
        $res['status'] = 0;
        $res['error'] = 'answer too large';
        $res['body'] = '';
    }
    $res['ms'] = (int)round((microtime(true) - $t0) * 1000);
    return $res;
}

/** OpenStreetMap allows one request per second for the whole application: take the turn, wait the gap, and keep it until released. */
function nominatim_turn(string $dir, int $gapMs)
{
    if ($dir === '') return null;
    $h = @fopen($dir . '/nominatim.lock', 'c+');
    if (!$h) return null;
    $deadline = microtime(true) + 3.0;
    while (!flock($h, LOCK_EX | LOCK_NB)) {
        if (microtime(true) > $deadline) {
            fclose($h);
            return false;
        }
        usleep(50000);
    }
    $last = (float)stream_get_contents($h);
    $wait = $last + $gapMs / 1000 - microtime(true);
    if ($wait > 0) usleep((int)(min($wait, $gapMs / 1000) * 1e6));
    return $h;
}

function nominatim_done($h): void
{
    if (!$h) return;
    ftruncate($h, 0);
    rewind($h);
    fwrite($h, sprintf('%.3f', microtime(true)));
    flock($h, LOCK_UN);
    fclose($h);
}

/* ------------------------------------------------------------------- main */
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method === 'OPTIONS') {
    send_common();
    cors($cfg);
    header('Access-Control-Allow-Methods: GET');
    header('Access-Control-Allow-Headers: Accept, Content-Type');
    header('Access-Control-Max-Age: 86400');
    http_response_code(204);
    exit;
}
if ($method !== 'GET') fail($cfg, 405, 'Only GET is supported', ['Allow' => 'GET, OPTIONS']);

$dir = cache_dir($cfg);
$service = $_GET['s'] ?? '';
if (!is_string($service)) fail($cfg, 400, 'Bad request');
$ip = visitor($cfg);
$seen = [];
foreach (explode('&', (string)($_SERVER['QUERY_STRING'] ?? '')) as $pair) {
    if ($pair === '') continue;
    $name = urldecode(explode('=', $pair, 2)[0]);
    if (isset($seen[$name])) fail($cfg, 400, 'Bad request'); // the same parameter twice: ambiguous, so refused
    $seen[$name] = true;
}

/* --- s=check: can this server reach the services? (a few seconds; the result is reused for a short while) */
if ($service === 'check') {
    if ($dir !== '' && bump($dir, 'check:' . $ip, 60) > 8) fail($cfg, 429, 'Too many checks', ['Retry-After' => '30']);
    $saved = cache_read($dir, 'check');
    if ($saved && time() - $saved['t'] < (int)$cfg['check_cache']) finish($cfg, 200, $saved['body'], ['Cache-Control' => 'no-store']);
    $tiny = [
        'forecast' => 'latitude=35.69&longitude=51.39&current=temperature_2m&forecast_days=1',
        'air'      => 'latitude=35.69&longitude=51.39&hourly=us_aqi&forecast_days=1',
        'geocode'  => 'name=Tehran&count=1&format=json',
    ];
    $up = [];
    $short = $cfg;
    $short['timeout'] = min(4, (int)$cfg['timeout']);
    foreach ($tiny as $name => $q) {
        $r = http_get($cfg['upstream'][$name] . '?' . $q, $short);
        $j = $r['status'] === 200 ? json_decode($r['body'], true) : null;
        $up[$name] = ['ok' => is_array($j), 'ms' => $r['ms']];
    }
    $body = json_encode([
        'ok' => true, 'relay' => 1, 'v' => 1, 'up' => $up,
        'transport' => function_exists('curl_init') ? 'curl' : 'streams',
        'cache' => $dir !== '' ? 'writable' : 'none',
    ]);
    if ($dir !== '') cache_write($dir, 'check', $body);
    finish($cfg, 200, $body, ['Cache-Control' => 'no-store']);
}

if (!isset($SPEC[$service])) fail($cfg, 400, 'Unknown service');
$spec = $SPEC[$service];
$clean = [];
foreach ($_GET as $k => $v) {
    if ($k === 's') continue;
    if (!is_string($k) || !is_string($v) || !isset($spec['allow'][$k])) fail($cfg, 400, 'Unknown or malformed parameter');
    if (!value_ok($spec['allow'][$k], $v)) fail($cfg, 400, 'Invalid value for ' . $k);
    $clean[$k] = $v;
}
foreach ($spec['need'] as $k) if (!isset($clean[$k])) fail($cfg, 400, 'Missing ' . $k);
ksort($clean);
$parts = [];
foreach ($clean as $k => $v) $parts[] = rawurlencode($k) . '=' . str_replace('%2C', ',', rawurlencode($v));
$query = implode('&', $parts);

$key = sha1($service . "\n" . $query);
$ttl = (int)$cfg['ttl'][$service];
$staleMax = (int)$cfg['stale'][$service];
$entry = cache_read($dir, $key);
$age = $entry ? max(0, time() - $entry['t']) : 0;
$ok = function (string $body, int $age, string $how) use ($cfg, $ttl): void {
    finish($cfg, 200, $body, [
        'Cache-Control' => 'public, max-age=0, s-maxage=' . $ttl,
        'Age' => (string)$age,
        'X-Skyview-Cache' => $how,
    ]);
};
if ($entry && $age < $ttl) $ok($entry['body'], $age, 'hit');

/* a stored answer that is too old to use as is, but good enough when the service cannot be asked */
$fallback = function (int $status, string $reason, array $headers = []) use ($entry, $age, $staleMax, $cfg, $ok): void {
    if ($entry && $age <= $staleMax) $ok($entry['body'], $age, 'stale');
    fail($cfg, $status, $reason, $headers);
};

$isNom = isset($NOMINATIM[$service]);
if ($dir !== '') {
    if (bump($dir, 'ip:' . $ip . ($isNom ? ':n' : ':o'), 60) > (int)($isNom ? $cfg['nominatim_per_min'] : $cfg['rate_per_min'])) $fallback(429, 'Too many requests', ['Retry-After' => '30']);
    if (!$isNom && bump($dir, 'all:o', 60) > (int)$cfg['upstream_per_min']) $fallback(429, 'The relay is busy', ['Retry-After' => '20']);
}

$turn = null;
if ($isNom) {
    $turn = nominatim_turn($dir, (int)$cfg['nominatim_gap_ms']);
    if ($turn === false) $fallback(429, 'The relay is busy', ['Retry-After' => '5']);
}
$r = http_get($cfg['upstream'][$service] . '?' . $query, $cfg);
if ($isNom) nominatim_done($turn);

if ($r['status'] === 200) {
    $j = json_decode($r['body'], true);
    if (is_array($j)) {
        cache_write($dir, $key, $r['body']);
        $ok($r['body'], 0, 'miss');
    }
    $fallback(502, 'The service sent an unreadable answer');
}
if ($r['status'] === 400) {
    $j = json_decode($r['body'], true);
    finish($cfg, 400, is_array($j) ? $r['body'] : json_encode(['error' => true, 'reason' => 'The service rejected the request']), ['Cache-Control' => 'no-store']);
}
if ($r['status'] === 429) $fallback(429, 'The service is busy', ['Retry-After' => '30']);
if ($r['timeout']) $fallback(504, 'The service took too long');
$fallback(502, $r['status'] > 0 ? 'The service answered with an error' : 'The service could not be reached');
