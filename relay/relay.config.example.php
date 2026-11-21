<?php
/*
 * Optional settings for relay.php. Copy this file to relay.config.php (same folder) and keep only the lines you want to change;
 * everything else keeps its default. A relay that has no such file works with the defaults.
 */
return [
    // Behind a CDN, so that visitors are told apart by their own address (look up the header your CDN uses):
    // 'ip_header' => 'HTTP_X_FORWARDED_FOR',

    // A contact (e-mail or address) the services can reach you at. OpenStreetMap asks for one.
    // 'contact' => 'you@example.com',

    // Another site that shows the app and calls this relay from the visitor's browser:
    // 'cors_origins' => ['https://weather.example.com'],

    // How long a stored answer is used as is, in seconds (forecast 5 minutes, air quality 30 minutes):
    // 'ttl' => ['forecast' => 300, 'air' => 1800],

    // Budgets (requests per minute): per visitor address, and for all visitors together.
    // 'rate_per_min' => 240,
    // 'upstream_per_min' => 500,

    // Seconds to wait for a service before giving up on it.
    // 'timeout' => 8,

    // Where stored answers are kept (empty: a folder in the server's temp directory).
    // 'cache_dir' => '/home/USER/skyview-cache',

    // Point a service at a mirror or your own copy:
    // 'upstream' => ['forecast' => 'https://example.org/v1/forecast'],
];
