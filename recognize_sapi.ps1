param(
  [Parameter(Mandatory = $true)][string]$WavPath
)

$ErrorActionPreference = 'Stop'

try {
  Add-Type -AssemblyName System.Speech
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN')
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine -ArgumentList $culture
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.SetInputToWaveFile($WavPath)
  $parts = New-Object System.Collections.Generic.List[string]
  while ($true) {
    try {
      $result = $engine.Recognize()
    }
    catch {
      break
    }
    if ($null -eq $result) { break }
    if ($result.Text) { $parts.Add($result.Text) }
  }
  $engine.Dispose()
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  [Console]::Out.WriteLine(($parts -join ''))
  exit 0
}
catch {
  [Console]::Error.WriteLine("ERROR: " + $_.Exception.Message)
  exit 1
}
