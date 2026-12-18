/*
 * Anvil IDE.exe: starts Anvil IDE on Windows.
 *
 * It runs the Anvil server (node anvil\bin\anvil edit) without a console
 * window, waits for the address it prints, and opens that address in a
 * Microsoft Edge app window (or the default browser when Edge is missing).
 * The server stops by itself when the window is closed
 * (ANVIL_EXIT_WHEN_CLOSED), so this program does not wait for it.
 *
 * Layout next to this file: node\node.exe, anvil\bin\anvil, toolchain\.
 */
#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define PATH_CHARS 1024

static void message(const wchar_t *text) { MessageBoxW(NULL, text, L"Anvil IDE", MB_ICONERROR | MB_OK); }

/* the first existing file among Edge's usual places */
static BOOL find_edge(wchar_t *out) {
  const wchar_t *vars[] = {L"ProgramFiles(x86)", L"ProgramFiles", L"LOCALAPPDATA"};
  for (int i = 0; i < 3; i++) {
    wchar_t base[PATH_CHARS];
    if (!GetEnvironmentVariableW(vars[i], base, PATH_CHARS)) continue;
    swprintf(out, PATH_CHARS, L"%ls\\Microsoft\\Edge\\Application\\msedge.exe", base);
    if (GetFileAttributesW(out) != INVALID_FILE_ATTRIBUTES) return TRUE;
  }
  return FALSE;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
  (void)instance;
  (void)previous;
  (void)args;
  (void)show;

  wchar_t dir[PATH_CHARS];
  DWORD len = GetModuleFileNameW(NULL, dir, PATH_CHARS);
  if (len == 0 || len >= PATH_CHARS) return 1;
  *wcsrchr(dir, L'\\') = 0;

  wchar_t local[PATH_CHARS], home[PATH_CHARS], data[PATH_CHARS], log_path[PATH_CHARS];
  if (!GetEnvironmentVariableW(L"LOCALAPPDATA", local, PATH_CHARS)) wcscpy(local, dir);
  if (!GetEnvironmentVariableW(L"USERPROFILE", home, PATH_CHARS)) wcscpy(home, dir);
  swprintf(data, PATH_CHARS, L"%ls\\Anvil", local);
  CreateDirectoryW(data, NULL);

  /* the server writes to a log file that disappears when it exits; we read its address from it */
  swprintf(log_path, PATH_CHARS, L"%ls\\ide-%lu.log", data, (unsigned long)GetCurrentProcessId());
  SECURITY_ATTRIBUTES inherit = {sizeof inherit, NULL, TRUE};
  HANDLE log = CreateFileW(log_path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &inherit,
                           CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, NULL);
  if (log == INVALID_HANDLE_VALUE) {
    message(L"Anvil IDE could not create its log file.");
    return 1;
  }

  int argc = 0;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  wchar_t line[4 * PATH_CHARS];
  swprintf(line, sizeof line / sizeof *line, L"\"%ls\\node\\node.exe\" \"%ls\\anvil\\bin\\anvil\" edit", dir, dir);
  if (argv && argc > 1) {
    /* a file to open, from the file association or a shortcut */
    wcsncat(line, L" \"", sizeof line / sizeof *line - wcslen(line) - 1);
    wcsncat(line, argv[1], sizeof line / sizeof *line - wcslen(line) - 1);
    wcsncat(line, L"\"", sizeof line / sizeof *line - wcslen(line) - 1);
  }
  SetEnvironmentVariableW(L"ANVIL_NO_OPEN", L"1");
  SetEnvironmentVariableW(L"ANVIL_EXIT_WHEN_CLOSED", L"1");

  STARTUPINFOW si;
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = NULL;
  si.hStdOutput = log;
  si.hStdError = log;
  PROCESS_INFORMATION server;
  if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, home, &si, &server)) {
    message(L"Anvil IDE could not start Node.js. Reinstall Anvil.");
    return 1;
  }
  CloseHandle(log);
  CloseHandle(server.hThread);

  HANDLE reader = CreateFileW(log_path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                              OPEN_EXISTING, 0, NULL);
  char text[16384];
  size_t have = 0;
  char url[256] = {0};
  for (int waited = 0; waited < 600 && !url[0]; waited++) { /* up to 60 seconds */
    DWORD got = 0;
    if (reader != INVALID_HANDLE_VALUE && have < sizeof text - 1) {
      ReadFile(reader, text + have, (DWORD)(sizeof text - 1 - have), &got, NULL);
      have += got;
      text[have] = 0;
    }
    const char *at = strstr(text, "http://127.0.0.1:");
    if (at) {
      const char *end = at;
      while (*end && *end != ' ' && *end != '\r' && *end != '\n') end++;
      if (*end && (size_t)(end - at) < sizeof url) {
        memcpy(url, at, (size_t)(end - at));
        break;
      }
    }
    if (WaitForSingleObject(server.hProcess, 0) == WAIT_OBJECT_0) break; /* the server stopped */
    Sleep(100);
  }
  if (reader != INVALID_HANDLE_VALUE) CloseHandle(reader);

  if (!url[0]) {
    wchar_t shown[16384 + 256];
    int n = swprintf(shown, 256, L"The Anvil server stopped before Anvil IDE could open.\n\n");
    MultiByteToWideChar(CP_UTF8, 0, text, -1, shown + n, (int)(sizeof shown / sizeof *shown) - n);
    TerminateProcess(server.hProcess, 1);
    message(shown);
    return 1;
  }
  CloseHandle(server.hProcess);

  wchar_t wurl[256];
  MultiByteToWideChar(CP_UTF8, 0, url, -1, wurl, 256);
  wchar_t edge[PATH_CHARS];
  if (find_edge(edge)) {
    /* an app window: no tabs or address bar, its own profile for Anvil */
    wchar_t command[4 * PATH_CHARS];
    swprintf(command, sizeof command / sizeof *command,
             L"\"%ls\" --app=%ls --user-data-dir=\"%ls\\window\" --no-first-run --no-default-browser-check --window-size=1360,860",
             edge, wurl, data);
    STARTUPINFOW esi;
    memset(&esi, 0, sizeof esi);
    esi.cb = sizeof esi;
    PROCESS_INFORMATION browser;
    if (CreateProcessW(NULL, command, NULL, NULL, FALSE, 0, NULL, NULL, &esi, &browser)) {
      CloseHandle(browser.hThread);
      CloseHandle(browser.hProcess);
      return 0;
    }
  }
  ShellExecuteW(NULL, L"open", wurl, NULL, NULL, SW_SHOWNORMAL);
  return 0;
}
