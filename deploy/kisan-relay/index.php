<?php
// Kisan relay for OBH, hosted in Iran next to the Sadad relay
// (https://ir.obhco.ir/kisan/). Kisan's web service (mizeonline.ir) does
// not answer foreign IPs, so OBH sends its tax-invoice calls here
// (KISAN_API_URL=https://ir.obhco.ir/kisan) and this file forwards them.
// Only Kisan's five endpoints are forwarded, and only with the shared
// secret. Nothing is stored or logged.

// Must equal KISAN_RELAY_SECRET in OBH's .env.production.
const RELAY_SECRET = 'CHANGE_ME';
const KISAN_BASE = 'https://mizeonline.ir';
const ALLOWED = [
    'identity/api/servicetoken',
    'taxpayer/api/InvoiceExternalService_v6',
    'taxpayer/api/InvoiceExternalService_v6/InquiryByUniqueId',
    'taxpayer/api/InvoiceExternalService_v6/InvoiceRevok',
    'taxpayer/api/CommodityServiceExternalService',
];

header('Content-Type: application/json; charset=utf-8');

function fail($status, $message) {
    http_response_code($status);
    echo json_encode(['relayError' => $message]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    fail(405, 'POST only');
}
$secret = $_SERVER['HTTP_X_RELAY_SECRET'] ?? '';
if (strlen(RELAY_SECRET) < 32 || RELAY_SECRET === 'CHANGE_ME' || !hash_equals(RELAY_SECRET, $secret)) {
    fail(403, 'forbidden');
}

// .htaccess rewrites /kisan/<path> to index.php?path=<path>.
$path = trim($_GET['path'] ?? '', '/');
if (!in_array($path, ALLOWED, true)) {
    fail(404, 'unknown endpoint');
}

// Invoices go in batches, so allow more than the payment relays do.
$body = file_get_contents('php://input');
if ($body === false || strlen($body) > 2097152) {
    fail(400, 'bad body');
}

$headers = ['Content-Type: application/json; charset=utf-8', 'Accept: application/json'];
// The Kisan token, on every call after sign-in. Some hosts pass it only
// as REDIRECT_HTTP_AUTHORIZATION after a rewrite.
$auth = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
if ($auth !== '') {
    $headers[] = 'Authorization: ' . $auth;
}

$ch = curl_init(KISAN_BASE . '/' . $path);
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_POSTFIELDS => $body,
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_CONNECTTIMEOUT => 10,
    CURLOPT_TIMEOUT => 55,
    CURLOPT_SSL_VERIFYPEER => true,
]);
$response = curl_exec($ch);
if ($response === false) {
    $error = curl_error($ch);
    curl_close($ch);
    fail(502, 'kisan unreachable: ' . $error);
}
$status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

http_response_code($status);
echo $response;
