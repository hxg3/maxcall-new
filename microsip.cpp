/*
 * Copyright (C) 2011-2024 MicroSIP (http://www.microsip.org)
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation; either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software
 * Foundation, Inc., 59 Temple Place, Suite 330, Boston, MA  02111-1307  USA
 */

// microsip.cpp : Defines the class behaviors for the application.
//
#include "stdafx.h"
#include "microsip.h"
#include "mainDlg.h"
#include "const.h"
#include "settings.h"
#include "langpack.h"
#include "LoginWebDlg.h"
#include "AppUpdater.h"

#include "Strsafe.h"

#include "json.h"
#include "lib/MSIP.h"

#include <string>

#include <afxinet.h>
#include <Psapi.h>
#include <Dbghelp.h>

#pragma comment(lib, "Psapi")
#pragma comment(lib, "Dbghelp")

#ifdef _DEBUG
#define new DEBUG_NEW
#endif


// CmicrosipApp

BEGIN_MESSAGE_MAP(CmicrosipApp, CWinAppEx)
	ON_COMMAND(ID_HELP, &CWinAppEx::OnHelp)
END_MESSAGE_MAP()

void RecursiveDelete(CString path)
{
	if (!path.IsEmpty()) {
		CFileFind ff;
		if (path.Right(1) == _T("\\")) {
			path = path.Mid(0, path.GetLength() - 1);
		}
		BOOL res = ff.FindFile(path);
		while (res) {
			res = ff.FindNextFile();
			if (!ff.IsDots()) {
				if (ff.IsDirectory()) {
					path = ff.GetFilePath();
					CString path1 = path;
					path1.Append(_T("\\*.*"));
					RecursiveDelete(path1);
					RemoveDirectory(path);
				}
				else {
					DeleteFile(ff.GetFilePath());
				}
			}
		}
	}
}

// CmicrosipApp construction

CmicrosipApp::CmicrosipApp()
{
	// TODO: add construction code here,
	// Place all significant initialization in InitInstance
}


// The one and only CmicrosipApp object

CmicrosipApp theApp;

// CmicrosipApp initialization

CStringA wineVersion() {
	static const char * (CDECL *pwine_get_version)(void);
	HMODULE hntdll = GetModuleHandle(_T("ntdll.dll"));
	if (hntdll) {
		pwine_get_version = (const char* (*)())(void *)GetProcAddress(hntdll, "wine_get_version");
		if (pwine_get_version) {
			return pwine_get_version();
		}
	}
	return "n/a";
}

LONG WINAPI ExceptionFilter(EXCEPTION_POINTERS *ExceptionInfo)
{
	CTime tm = CTime::GetCurrentTime();
	bool sent = false;
	CString blockFileName = accountSettings.pathLocal;
	blockFileName.AppendFormat(_T("block_%d.%d.%d.%d.dat"), _GLOBAL_VERSION_COMMA);
	bool blockDump = PathFileExists(blockFileName);
	if (!blockDump) {
		CString filename;
		CFile file;
		// mini dump
		filename.Format(_T("%sdump%s.dmp"), accountSettings.pathLocal, tm.Format(_T("_%Y-%m-%d_%H-%M-%S")));
		if (file.Open(filename, CFile::modeCreate | CFile::modeReadWrite)) {
			MINIDUMP_EXCEPTION_INFORMATION MinidumpExceptionInfo;
			MinidumpExceptionInfo.ThreadId = GetCurrentThreadId();
			MinidumpExceptionInfo.ExceptionPointers = ExceptionInfo;
			MinidumpExceptionInfo.ClientPointers = FALSE;
			if (MiniDumpWriteDump(
				GetCurrentProcess(),
				GetCurrentProcessId(),
				file.m_hFile,
				MiniDumpNormal,
				//MINIDUMP_TYPE(MiniDumpWithIndirectlyReferencedMemory | MiniDumpScanMemory | MiniDumpWithFullMemory),
				&MinidumpExceptionInfo,
				NULL,
				NULL
			)) {
			}
			file.Close();
		}
	}
	if (pj_ready && pjsua_var.state == PJSUA_STATE_RUNNING && tm.GetTime() - startTime.GetTime() > 10) {
		// automatic restart after sip crash
		ShellExecute(NULL, NULL, accountSettings.exeFile, NULL, NULL, SW_SHOWDEFAULT);
		return EXCEPTION_EXECUTE_HANDLER;
	}
	else {
		CString message;
		if (blockDump) {
			message = Translate(_T("MaxCall encountered a critical error. Please contact your system administrator."));
			AfxMessageBox(message, MB_ICONERROR);
		}
		else {
#ifdef _GLOBAL_VIDEO
			message.Format(_T("A crash happened. Check your video card drivers or update DirectX. Try to install the LITE version (without video). Tracking info: %s%s"), tm.Format(_T("%Y%m%d%H%M%S")), sent ? _T("Y") : _T("N"));
#else
			message.Format(_T("MaxCall encountered an unexpected error. Please contact your system administrator. Tracking info: %s%s"), tm.Format(_T("%Y%m%d%H%M%S")), sent ? _T("Y") : _T("N"));
#endif
			AfxMessageBox(message, MB_ICONERROR);
		}
		return EXCEPTION_EXECUTE_HANDLER;
	}
	return EXCEPTION_CONTINUE_SEARCH;
}

struct MsipEnumWindowsProcData {
	HINSTANCE hInst;
	HWND hWnd;
	int count;
};

// يفحص سطر الأوامر بحثاً عن --test-feedback (قد يكون argv[0] أول الرمز أو لا).
// وضع بلا واجهة: يفحص مسار طلب قائمة التغذية الراجعة على جهاز حقيقي.
static bool IsFeedbackTestCommandLine(LPCTSTR cmdLine)
{
	if (!cmdLine) return false;
	CString s(cmdLine);
	s.Trim();
	if (s.IsEmpty()) return false;
	int sp = s.Find(_T(' '));
	if (sp > 0) {
		CString first = s.Left(sp);
		if (first.Find(_T("--test-feedback")) < 0) {
			s = s.Mid(sp + 1);
			s.Trim();
		}
	}
	return s.CompareNoCase(_T("--test-feedback")) == 0;
}

BOOL CALLBACK MsipEnumWindowsProc(HWND hWnd, LPARAM lParam)
{
	MsipEnumWindowsProcData *data = (MsipEnumWindowsProcData *)lParam;
	HINSTANCE hInstance = (HINSTANCE)GetWindowLongPtr(hWnd, GWLP_HINSTANCE);
	if (hInstance && hInstance == data->hInst && GetWindow(hWnd, GW_OWNER) == (HWND)0) {
		TCHAR className[256];
		if (GetClassName(hWnd, className, 256)) {
			if (StrCmp(className, _T(_GLOBAL_NAME)) == 0) {
				//--
				DWORD dwProcessID;
				GetWindowThreadProcessId(hWnd, &dwProcessID);
				HANDLE hProcess = OpenProcess(PROCESS_QUERY_INFORMATION |
					PROCESS_VM_READ, FALSE, dwProcessID);
				if (hProcess) {
					TCHAR exeFilePath[MAX_PATH];
					if (GetModuleFileNameEx(hProcess, NULL, exeFilePath, MAX_PATH)) {
						if (StrCmpI (exeFilePath, accountSettings.exeFile) == 0) {
							data->hWnd = hWnd;
							data->count++;
							return FALSE;
						}
					}
					CloseHandle(hProcess);
				}
				//--
			}
		}
	}
	return TRUE;
}

// ---------------------------------------------------------------------------
// Local auto-login control pipe (native host -> app). Same-machine only.
// Receives one JSON object per line on \\.\pipe\MaxCareAutoLogin:
//   {"cmd":"login",...} / {"cmd":"logout"}
// Credentials are passed in memory only; never written to disk.
// ---------------------------------------------------------------------------
static HWND g_autoLoginTarget = NULL;
static HANDLE g_pipeThread = NULL;
static volatile BOOL g_pipeStop = FALSE;
#define AUTO_PIPE_NAME _T("\\\\.\\pipe\\MaxCareAutoLogin")

void SetAutoLoginTarget(HWND hWnd) { g_autoLoginTarget = hWnd; }

static CString Utf8ToCString(const std::string& s)
{
	if (s.empty()) return _T("");
	return MSIP::Utf8DecodeUni(CStringA(s.c_str(), (int)s.size()));
}

static void PostAuto(UINT msg, AutoLoginData* payload)
{
	HWND target = g_autoLoginTarget;
	if (!target && mainDlg && mainDlg->m_hWnd) target = mainDlg->m_hWnd;
	if (!target) { if (payload) delete payload; return; }
	if (!::PostMessage(target, msg, 0, (LPARAM)payload)) { if (payload) delete payload; }
}

static void HandlePipeLine(std::string line)
{
	// strip CR/LF and whitespace-only lines
	while (!line.empty() && (line.back() == '\n' || line.back() == '\r' || line.back() == ' ')) line.pop_back();
	if (line.empty()) return;
	Json::Value root;
	Json::Reader reader;
	if (!reader.parse(line, root)) return;
	CString cmd = Utf8ToCString(root.get("cmd", "").asString());
	if (cmd == _T("login")) {
		AutoLoginData* p = new AutoLoginData;
		p->extension = Utf8ToCString(root.get("extension", "").asString());
		p->password = Utf8ToCString(root.get("password", "").asString());
		p->server = Utf8ToCString(root.get("server", "").asString());
		p->name = Utf8ToCString(root.get("name", "").asString());
		p->agentLoginName = Utf8ToCString(root.get("agentLoginName", "").asString());
		if (p->extension.IsEmpty() || p->password.IsEmpty()) { delete p; return; }
		PostAuto(UM_AUTO_LOGIN, p);
	}
	else if (cmd == _T("logout")) {
		PostAuto(UM_AUTO_LOGOUT, NULL);
	}
}

static DWORD WINAPI AutoLoginPipeThread(LPVOID)
{
	while (!g_pipeStop) {
		HANDLE hPipe = CreateNamedPipe(AUTO_PIPE_NAME, PIPE_ACCESS_INBOUND,
			PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, 4096, 4096, 0, NULL);
		if (hPipe == INVALID_HANDLE_VALUE) { Sleep(500); continue; }
		BOOL connected = ConnectNamedPipe(hPipe, NULL) ? TRUE : (GetLastError() == ERROR_PIPE_CONNECTED);
		if (connected) {
			std::string data;
			char buf[4096];
			DWORD read = 0;
			for (;;) {
				BOOL ok = ReadFile(hPipe, buf, sizeof(buf), &read, NULL);
				if (!ok || read == 0) break;
				data.append(buf, read);
				if (data.size() > (1u << 20)) break; // 1 MB safety cap
			}
			DisconnectNamedPipe(hPipe);
			size_t pos = 0, nl;
			while ((nl = data.find('\n', pos)) != std::string::npos) {
				HandlePipeLine(data.substr(pos, nl - pos));
				pos = nl + 1;
			}
			if (pos < data.size()) HandlePipeLine(data.substr(pos)); // trailing line without \n
		}
		CloseHandle(hPipe);
		if (g_pipeStop) break;
	}
	return 0;
}

static void StartAutoLoginPipe()
{
	if (g_pipeThread) return;
	g_pipeStop = FALSE;
	g_pipeThread = CreateThread(NULL, 0, AutoLoginPipeThread, NULL, 0, NULL);
}

BOOL CmicrosipApp::InitInstance()
{
	// An update payload restarts as `MaxCall.exe --apply <target> <source> <pid>`.
	// It must not touch settings, must not be treated as a second instance and
	// must never reach the message pump, so it is handled before anything else.
	if (AppUpdate::IsApplyCommandLine(theApp.m_lpCmdLine)) {
		AppUpdate::RunApplyStage(_T(""), _T(""));
		return FALSE;
	}

	accountSettings.Init();

	// Headless install: drives exactly the path the update banner's button
	// drives, so the release test can prove it works without a human clicking.
	if (AppUpdate::IsSelfUpdateCommandLine(theApp.m_lpCmdLine)) {
		AppUpdate::RunSelfUpdate(accountSettings.exeFile, accountSettings.pathLocal,
			accountSettings.updateChannel == 1
				? AppUpdate::ChannelBeta : AppUpdate::ChannelStable);
		return FALSE;
	}

	// Headless reproduction of the post-login PJSIP initialization. Lets the
	// Windows runner catch a startup crash without needing an interactive
	// desktop or a human clicking Sign in.
	if (_tcsstr(theApp.m_lpCmdLine, _T("--diag-init")) != NULL) {
		CmainDlg* diagDlg = new CmainDlg;
		diagDlg->PJCreate();
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) { fprintf(f, "[diag] PJCreate returned\n"); fclose(f); }
		return FALSE;
	}

	// Headless dump of the PJSIP sound devices with their indices. Lets the
	// agent on a remote PC report the exact names MaxCall sees, without a UI.
	if (_tcsstr(theApp.m_lpCmdLine, _T("--diag-audio")) != NULL) {
		CmainDlg* diagDlg = new CmainDlg;
		diagDlg->PJCreate();
		unsigned count = PJMEDIA_AUD_MAX_DEVS;
		pjmedia_aud_dev_info devs[PJMEDIA_AUD_MAX_DEVS];
		pj_status_t st = pjsua_enum_aud_devs(devs, &count);
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) {
			fprintf(f, "[diag-audio] status=%d count=%u\n", (int)st, count);
			for (unsigned i = 0; i < count; ++i) {
				fprintf(f, "[diag-audio] %u name=%s in=%u out=%u\n",
					i, devs[i].name, devs[i].input_count, devs[i].output_count);
			}
			fclose(f);
		}
		return FALSE;
	}

	// Headless check of the group-transfer POST: same URL, headers and form
	// encoding the shell uses, so the runner can prove the C++ half end to end.
	if (_tcsstr(theApp.m_lpCmdLine, _T("--diag-xfer")) != NULL) {
		const char* envUser = getenv("MAXCALL_TEST_USER");
		const char* envPass = getenv("MAXCALL_TEST_PASS");
		if (envUser && envPass) {
			CString username(envUser), password(envPass);
			CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
			CString post = _T("targets=104&origin=103&caller=91128088");
			URLGetAsyncData r = URLGetSync(
				_T("http://maxcall.local:3001/api/transfer/group"), true, post, headers);
			FILE* f = fopen("maxcall_debug.log", "a");
			if (f) {
				fprintf(f, "[diag-xfer] status=%d body=%s\n", r.statusCode, (LPCSTR)r.body);
				fclose(f);
			}
		}
		else {
			FILE* f = fopen("maxcall_debug.log", "a");
			if (f) { fprintf(f, "[diag-xfer] missing test credentials\n"); fclose(f); }
		}
		return FALSE;
	}

	// Headless check of the feedback queue (Tasks tab): runs the very same
	// request the tab makes, so the Windows CI job can prove on a real machine
	// that the server answers with tasks instead of an empty list.
	if (IsFeedbackTestCommandLine(theApp.m_lpCmdLine)) {
		CString report;
		RunFeedbackSelfTest(report);
		return FALSE;
	}

	// Discard whatever an interrupted update left behind, so the program's folder
	// holds MaxCall.exe and nothing else.
	AppUpdate::CleanupLeftovers(accountSettings.exeFile,
		accountSettings.pathLocal + _T("update"));
	// يبدأ MaxCall جلسة موثقة جديدة من الخادم عند كل تشغيل دون بيانات سابقة.
	accountSettings.AccountDelete(1);
	accountSettings.accountId = 0;
	accountSettings.account = Account();
	accountSettings.SettingsSave();

	// Listen for local auto-login commands before any login dialog.
	StartAutoLoginPipe();

	SetUnhandledExceptionFilter(ExceptionFilter);
	MsipEnumWindowsProcData data;
	data.hInst = AfxGetInstanceHandle();
	data.count = 0;
	HWND hWndRunning = NULL;

	EnumWindows(MsipEnumWindowsProc, (LPARAM)&data);
	if (data.count) {
		hWndRunning = data.hWnd;
	}

	//*((char*)NULL) = 0; //produce a crash!!

	bool cmdReset = lstrcmp(theApp.m_lpCmdLine, _T("/reset")) == 0;
	if (cmdReset) {
		if (hWndRunning) {
			::SendMessage(hWndRunning, WM_CLOSE, NULL, NULL);
		}
		if (AfxMessageBox(Translate(_T("Do you want to delete user data and program settings? This action cannot be undone.")), MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SYSTEMMODAL) == IDYES) {
			if (AfxMessageBox(Translate(_T("Are you sure you want to delete?")), MB_YESNO | MB_ICONQUESTION | MB_SYSTEMMODAL) == IDYES) {
				RecursiveDelete(accountSettings.appDataRoaming);
				if (!::PathFileExists(accountSettings.appDataLocal + _T("Uninstall.exe"))) {
					RecursiveDelete(accountSettings.appDataLocal);
				}
			}
		}
		return FALSE;
	}
	bool cmdExit = lstrcmp(theApp.m_lpCmdLine, _T("/exit")) == 0;
	if (cmdExit) {
		if (hWndRunning) {
			::SendMessage(hWndRunning, WM_CLOSE, NULL, NULL);
		}
		return FALSE;
	}
	if (hWndRunning) {
		if ( lstrcmp(theApp.m_lpCmdLine, _T("/minimized"))==0) {
		} else if ( lstrcmp(theApp.m_lpCmdLine, _T("/hidden"))==0) {
		} else {
			bool activate = true;
			if (lstrlen(theApp.m_lpCmdLine)) {
				COPYDATASTRUCT cd;
				cd.dwData = 1;
				cd.lpData = theApp.m_lpCmdLine;
				cd.cbData = sizeof(TCHAR) * (lstrlen(theApp.m_lpCmdLine) + 1);
				activate = ::SendMessage(hWndRunning, WM_COPYDATA, NULL, (LPARAM)&cd);
			}
			if (activate && !MACRO_SILENT) {
				// الوضع الحديث: أعِد القشرة — لا تعرض الكلاسيكية أبداً
				COPYDATASTRUCT cd2;
				cd2.dwData = 1;
				TCHAR sh[] = _T("/showshell");
				cd2.lpData = sh;
				cd2.cbData = sizeof(sh);
				::SendMessage(hWndRunning, WM_COPYDATA, NULL, (LPARAM)&cd2);
			}
		}
		return FALSE;
	} else {
		if (lstrcmp(theApp.m_lpCmdLine, _T("/answer")) == 0
			|| lstrcmp(theApp.m_lpCmdLine, _T("/hangupall")) == 0
			) {
			return FALSE;
		}
	}

	// InitCommonControlsEx() is required on Windows XP if an application
	// manifest specifies use of ComCtl32.dll version 6 or later to enable
	// visual styles.  Otherwise, any window creation will fail.
	// Set this to include all the common control classes you want to use
	// in your application.
	INITCOMMONCONTROLSEX InitCtrls;
	InitCtrls.dwSize = sizeof(InitCtrls);
	InitCtrls.dwICC = ICC_LISTVIEW_CLASSES |
		ICC_LINK_CLASS | 
		ICC_BAR_CLASSES | 
		ICC_LINK_CLASS | 
		ICC_STANDARD_CLASSES | 
		ICC_TAB_CLASSES | 
		ICC_UPDOWN_CLASS;

	InitCommonControlsEx(&InitCtrls);

	// Initialize OLE libraries (need this for Virtual Display)
	if (!AfxOleInit())
	{
		AfxMessageBox(_T("OLE initialization failed.  Make sure that the OLE libraries are the correct version."));
		return FALSE;
	}

	AfxEnableControlContainer();

	// disabled, conflict with AfxOleInit
	//if (CoInitializeEx(NULL, COINIT_MULTITHREADED) != S_OK)
	//{
	//	AfxMessageBox(_T("COM initialization failed."));
	//	return FALSE;
	//}

	AfxInitRichEdit2();

	InitShellManager();

	WNDCLASS wc;
	// Get the info for this class.
    // #32770 is the default class name for dialogs boxes.
	::GetClassInfo(AfxGetInstanceHandle(), L"#32770", &wc);
	wc.lpszClassName = _T(_GLOBAL_NAME);
	// Register this class so that MFC can use it.
	if (!::AfxRegisterClass(&wc)) return FALSE;

	// Ask for a newer build before the login screen appears. The main dialog is
	// only created after a successful login, so waiting until then meant a
	// machine that could not register never saw the update at all.
	AppUpdate::StartPreflight(accountSettings.updateChannel == 1
		? AppUpdate::ChannelBeta : AppUpdate::ChannelStable);

	// MaxCall Login Dialog
	if (_tcsstr(theApp.m_lpCmdLine, _T("/minimized")) == NULL
		&& _tcsstr(theApp.m_lpCmdLine, _T("/hidden")) == NULL
		&& _tcsstr(theApp.m_lpCmdLine, _T("/exit")) == NULL
		&& _tcsstr(theApp.m_lpCmdLine, _T("/reset")) == NULL
		) {
		LoginWebDlg loginDlg;
		INT_PTR loginResult = loginDlg.DoModal();
		{
			FILE* f = fopen("maxcall_debug.log", "a");
			if (f) {
				fprintf(f, "[login] dialog result=%d success=%d\n", (int)loginResult, loginDlg.loginSuccess ? 1 : 0);
				fclose(f);
			}
		}
		if (loginResult != IDOK || !loginDlg.loginSuccess) {
			return FALSE;
		}
	}

	CmainDlg *mainDlg = new CmainDlg;
	m_pMainWnd = mainDlg;

	if (!m_pMainWnd) {
		// return FALSE so that we exit the
		// application, rather than start the application's message pump.
		return FALSE;
	}

	if (!mainDlg->GetDlgItem(IDC_MAIN_TAB)) {
		DWORD error = GetLastError();
		CString message;
		message.Format(_T("Window creation failed. Error %d"), error);
		AfxMessageBox(message, MB_ICONERROR);
		return FALSE;
	}

	//--

	mainDlg->OnCreated();

	//--

	return TRUE;

}
