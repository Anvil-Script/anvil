; The Windows installer for Anvil and Anvil IDE (Inno Setup 6).
; desktop/windows/build.sh prepares the files and runs:
;   iscc /DAppVersion=<version> /DStage=<folder> /O<output folder> anvil.iss
;
; It installs for the current user, without administrator rights, into
; %LOCALAPPDATA%\Programs\Anvil. Updates from Anvil IDE run it with
; /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /RELAUNCH=1.

#ifndef AppVersion
  #error AppVersion is not set
#endif
#ifndef Stage
  #error Stage is not set
#endif

[Setup]
AppId={{4F0B6C0E-9C1E-4F0F-9C7D-7E2B5A3D2A61}
AppName=Anvil
AppVersion={#AppVersion}
AppVerName=Anvil {#AppVersion}
AppPublisher=Ionescu Teofil-Mihai
AppPublisherURL=https://anvil-script.github.io/anvil/
AppSupportURL=https://github.com/Anvil-Script/anvil/issues
AppUpdatesURL=https://github.com/Anvil-Script/anvil/releases
DefaultDirName={localappdata}\Programs\Anvil
DefaultGroupName=Anvil
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputBaseFilename=anvil-windows-x86_64-setup
Compression=lzma2/ultra64
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
SetupIconFile=anvil.ico
UninstallDisplayIcon={app}\Anvil IDE.exe
UninstallDisplayName=Anvil {#AppVersion}
LicenseFile=..\..\LICENSE
ChangesEnvironment=yes
ChangesAssociations=yes
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "addtopath"; Description: "Add the anvil command to PATH"
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[InstallDelete]
; files from the version being replaced, so nothing old is left behind
Type: filesandordirs; Name: "{app}\anvil"
Type: filesandordirs; Name: "{app}\node"
Type: filesandordirs; Name: "{app}\toolchain"

[Icons]
Name: "{autoprograms}\Anvil IDE"; Filename: "{app}\Anvil IDE.exe"
Name: "{autodesktop}\Anvil IDE"; Filename: "{app}\Anvil IDE.exe"; Tasks: desktopicon

[Registry]
; .anvil files open in Anvil IDE
Root: HKCU; Subkey: "Software\Classes\.anvil"; ValueType: string; ValueName: ""; ValueData: "Anvil.Source"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\Anvil.Source"; ValueType: string; ValueName: ""; ValueData: "Anvil program"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Anvil.Source\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\Anvil IDE.exe,0"
Root: HKCU; Subkey: "Software\Classes\Anvil.Source\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Anvil IDE.exe"" ""%1"""
; the anvil command
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Tasks: addtopath; Check: NotInPath(ExpandConstant('{app}\bin'))

[Run]
Filename: "{app}\Anvil IDE.exe"; Description: "Open Anvil IDE"; Flags: nowait postinstall skipifsilent
; after an update from Anvil IDE
Filename: "{app}\Anvil IDE.exe"; Flags: nowait; Check: Relaunch

[Code]
function NotInPath(Dir: string): Boolean;
var
  Paths: string;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Paths) then
    Result := True
  else
    Result := Pos(';' + Uppercase(Dir) + ';', ';' + Uppercase(Paths) + ';') = 0;
end;

function Relaunch(): Boolean;
begin
  Result := WizardSilent() and (ExpandConstant('{param:relaunch|0}') = '1');
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Paths, Dir: string;
  At: Integer;
begin
  if CurUninstallStep <> usUninstall then exit;
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Paths) then exit;
  Dir := ExpandConstant('{app}\bin');
  At := Pos(';' + Uppercase(Dir), Uppercase(Paths));
  if At > 0 then
  begin
    Delete(Paths, At, Length(Dir) + 1);
    RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Paths);
  end;
end;
