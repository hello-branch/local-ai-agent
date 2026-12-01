<#
=============================================================================
 Windows 방화벽 인바운드 규칙 설정 (다중 사용자 모드) – [Phase 3]
-----------------------------------------------------------------------------
 설계서 §6.2 HTTP 운영 보완책: 허용한 사용자 PC에서만 앱 포트(기본 3000)에 접속할 수 있게 한다.
 앱 자체도 network.allowedIps로 한 번 더 검사하므로 두 곳의 목록을 같게 유지한다.

 사용법 (관리자 권한 PowerShell):
   .\scripts\setup-firewall.ps1 -AllowedIps 192.168.10.21,192.168.10.22,192.168.10.0/24
   .\scripts\setup-firewall.ps1 -Remove          # 규칙 삭제

 - llama-server 포트(8081, 8082)는 127.0.0.1에만 열리므로 규칙을 만들지 않는다.
 - 같은 이름의 기존 규칙은 지우고 다시 만든다(목록 변경 시 다시 실행).
=============================================================================
#>
param(
  # 접속을 허용할 IP 또는 CIDR 목록
  [string[]]$AllowedIps = @(),
  # 앱 포트
  [int]$Port = 3000,
  # 규칙만 삭제
  [switch]$Remove
)

$ErrorActionPreference = "Stop"
$RuleName = "Local AI Agent (TCP $Port)"

# 관리자 권한 확인
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error "관리자 권한 PowerShell에서 실행하세요."
}

# 기존 규칙 삭제
Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
if ($Remove) {
  Write-Host "방화벽 규칙을 삭제했습니다: $RuleName"
  exit 0
}

if ($AllowedIps.Count -eq 0) {
  Write-Error "-AllowedIps 로 허용할 사용자 PC 주소를 하나 이상 지정하세요. 예: -AllowedIps 192.168.10.21,192.168.10.22"
}

# 허용 IP에서 오는 TCP 연결만 허용 (사설망·도메인 프로필)
New-NetFirewallRule `
  -DisplayName $RuleName `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort $Port `
  -RemoteAddress $AllowedIps `
  -Profile Domain,Private `
  -Action Allow | Out-Null

Write-Host "방화벽 규칙을 만들었습니다: $RuleName"
Write-Host "허용 IP: $($AllowedIps -join ', ')"
Write-Host "config/agent.config.jsonc 의 network.allowedIps 에도 같은 목록을 넣으세요."
