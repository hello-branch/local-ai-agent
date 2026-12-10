<#
=============================================================================
 Windows 방화벽 인바운드 규칙 설정 (다중 사용자 모드) – [Phase 3]
-----------------------------------------------------------------------------
 설계서 §6.2 HTTP 운영 보완책: 사내망 PC만 앱 포트(기본 3000)에 접속할 수 있게 한다.
 실제 접속 허용은 앱이 한 번 더 검사한다(이 PC 자동 허용 + 관리 → 접속 허용 등록 목록 + network.allowedIps).

 사용법 (관리자 권한 PowerShell):
   .\scripts\setup-firewall.ps1                   # 같은 네트워크 대역(LocalSubnet)에 포트 열기 (권장)
                                                  #  → PC 추가·삭제는 관리 화면에서만 하면 되고 이 스크립트는 다시 실행할 필요 없음
   .\scripts\setup-firewall.ps1 -AllowedIps 192.168.10.21,192.168.10.0/24   # 방화벽도 특정 주소로 좁히기
   .\scripts\setup-firewall.ps1 -Remove          # 규칙 삭제

 - llama-server 포트(8081, 8082)는 127.0.0.1에만 열리므로 규칙을 만들지 않는다.
 - 같은 이름의 기존 규칙은 지우고 다시 만든다(목록 변경 시 다시 실행).
=============================================================================
#>
param(
  # 접속을 허용할 IP 또는 CIDR 목록. 생략하면 LocalSubnet(이 PC와 같은 네트워크 대역)
  [string[]]$AllowedIps = @("LocalSubnet"),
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
  Write-Error "-AllowedIps 를 비워 둘 수 없습니다. 생략하면 LocalSubnet(같은 네트워크 대역)이 쓰입니다."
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
Write-Host "접속할 PC는 앱의 [관리 → 접속 허용] 화면에서 등록하세요. (이 PC는 자동 허용)"
