# Uploads agent-phones.csv (personal cells from the office roster + consent) to the check-in system.
# Run after updating the consent columns:  powershell -ExecutionPolicy Bypass -File upload-agent-phones.ps1
# Consent column: Y = agent verbally agreed (only these agents get texts). Anything else = not yet.
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rows = Import-Csv "$dir\agent-phones.csv" -Encoding UTF8
$book = @{}
foreach ($r in $rows) {
  if (-not $r.sisu_agent_id) { continue }
  $book["$($r.sisu_agent_id)"] = @{ name = $r.name; cell = $r.personal_cell; consent = ($r.consent.Trim().ToUpper() -in @("Y","YES")); consent_date = $r.consent_date }
}
# Heidi Allen's second SISU profile (265708) is the same person as Haidemarie Allen (268140).
if ($book.ContainsKey("268140")) { $book["265708"] = $book["268140"] }
$token = [Environment]::GetEnvironmentVariable("GROK_REPLIES_ADMIN_TOKEN","User")
$body = [Text.Encoding]::UTF8.GetBytes(($book | ConvertTo-Json -Depth 4))
$res = Invoke-RestMethod "https://grok-replies.msreg-agents.workers.dev/admin/agent-phones" -Method Post -Headers @{ Authorization = "Bearer $token" } -ContentType "application/json; charset=utf-8" -Body $body
"Uploaded. Agents: $($res.agents) | with cell: $($res.with_cell) | consented (will be texted): $($res.consented)"
"Still need consent: " + ($res.awaiting_consent -join ", ")
