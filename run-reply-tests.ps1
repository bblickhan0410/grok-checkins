param([string]$Model = "grok-4.20-0309-non-reasoning")
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$x = [Environment]::GetEnvironmentVariable("XAI_API_KEY","User")
$sys = [IO.File]::ReadAllText("$dir\reply-reader-prompt.txt", [Text.Encoding]::UTF8)
$tests = [IO.File]::ReadAllText("$dir\reply-tests.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
$pass = 0; $tokIn = 0; $tokOut = 0; $results = @()
foreach ($t in $tests) {
  $appt = if ($t.appt_date) { $t.appt_date } else { "2026-11-24" }
  $ctx = "today: 2026-11-24 (Tuesday)`nclient: Susan Steg`nappt_date: $appt"
  if ($t.previous_reply) { $ctx += "`nprevious_reply: $($t.previous_reply)" }
  $body = @{ model = $Model; temperature = 0; max_tokens = 400; response_format = @{ type = "json_object" }
    messages = @(@{ role = "system"; content = $sys }, @{ role = "user"; content = "$ctx`nreply: $($t.reply)" }) } | ConvertTo-Json -Depth 6
  $r = Invoke-RestMethod -Uri "https://api.x.ai/v1/chat/completions" -Headers @{ Authorization = "Bearer $x" } -Method Post -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType "application/json; charset=utf-8"
  $tokIn += $r.usage.prompt_tokens; $tokOut += $r.usage.completion_tokens
  $out = $r.choices[0].message.content | ConvertFrom-Json
  $fails = @()
  foreach ($p in $t.expect.PSObject.Properties) {
    $got = $out.($p.Name)
    if ($p.Value -eq "not_null") { if ($null -eq $got -or "$got" -eq "") { $fails += "$($p.Name)=null (want a value)" } }
    elseif ($null -eq $p.Value) { if ($null -ne $got) { $fails += "$($p.Name)=$got (want null)" } }
    elseif ("$got" -ne "$($p.Value)") { $fails += "$($p.Name)=$got (want $($p.Value))" }
  }
  if ($fails.Count -eq 0) { $pass++; $mark = "PASS" } else { $mark = "FAIL" }
  "{0} | {1}" -f $mark, $t.reply
  "      -> outcome=$($out.outcome) met=$($out.appt_met_date) signed=$($out.signed)/$($out.signed_date) type=$($out.agreement_type) resched=$($out.reschedule_date) next=$($out.next_step) @ $($out.next_step_date) conf=$($out.confidence)"
  if ($out.clarifying_question) { "      -> ask: $($out.clarifying_question)" }
  if ($fails) { "      !! " + ($fails -join '; ') }
  $results += [pscustomobject]@{ reply = $t.reply; result = $mark; output = ($out | ConvertTo-Json -Compress) }
}
"`n$pass / $($tests.Count) passed | model $Model | tokens in/out $tokIn/$tokOut"
$results | Export-Csv "$dir\reply-test-results.csv" -NoTypeInformation
