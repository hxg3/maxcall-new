#include "StdAfx.h"
#include "MainShellDlg.h"
#include "langpack.h"
#include "mainDlg.h"
#include "settings.h"
#include "global.h"
#include "lib/utf.h"
#include "lib/MSIP.h"
#include "json.h"

#include "WebView2.h"
#include <dwmapi.h>

// Forward declare
class MainShellDlg;

class ShellMsgHandler : public ICoreWebView2WebMessageReceivedEventHandler
{
public:
	MainShellDlg* m_dlg;
	ULONG m_refCount;

	ShellMsgHandler(MainShellDlg* dlg) : m_dlg(dlg), m_refCount(1) {}

	ULONG STDMETHODCALLTYPE AddRef() override { return ++m_refCount; }
	ULONG STDMETHODCALLTYPE Release() override {
		ULONG count = --m_refCount;
		if (count == 0) delete this;
		return count;
	}
	HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
		if (riid == IID_IUnknown || riid == IID_ICoreWebView2WebMessageReceivedEventHandler) {
			*ppv = static_cast<ICoreWebView2WebMessageReceivedEventHandler*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}

	HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* webview, ICoreWebView2WebMessageReceivedEventArgs* args) override
	{
		LPWSTR msg = nullptr;
		args->TryGetWebMessageAsString(&msg);
		if (msg) {
			CString strMsg(msg);
			PostMessage(m_dlg->m_hWnd, WM_SHELL_MESSAGE, 0, (LPARAM)new CString(strMsg));
			CoTaskMemFree(msg);
		}
		return S_OK;
	}
};

// WebView2 Environment callback
class ShellEnvCallback : public ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
{
public:
	MainShellDlg* m_dlg;
	ULONG m_refCount;

	ShellEnvCallback(MainShellDlg* dlg) : m_dlg(dlg), m_refCount(1) {}

	ULONG STDMETHODCALLTYPE AddRef() override { return ++m_refCount; }
	ULONG STDMETHODCALLTYPE Release() override {
		ULONG count = --m_refCount;
		if (count == 0) delete this;
		return count;
	}
	HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
		if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler) {
			*ppv = static_cast<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	HRESULT STDMETHODCALLTYPE Invoke(HRESULT result, ICoreWebView2Environment* env) override;
};

// WebView2 Controller callback
class ShellCtrlCallback : public ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
{
public:
	MainShellDlg* m_dlg;
	ULONG m_refCount;

	ShellCtrlCallback(MainShellDlg* dlg) : m_dlg(dlg), m_refCount(1) {}

	ULONG STDMETHODCALLTYPE AddRef() override { return ++m_refCount; }
	ULONG STDMETHODCALLTYPE Release() override {
		ULONG count = --m_refCount;
		if (count == 0) delete this;
		return count;
	}
	HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
		if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2ControllerCompletedHandler) {
			*ppv = static_cast<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	HRESULT STDMETHODCALLTYPE Invoke(HRESULT result, ICoreWebView2Controller* controller) override;
};

// NavigationCompleted callback — fires after HTML is fully loaded and JS is ready
class ShellNavHandler : public ICoreWebView2NavigationCompletedEventHandler
{
public:
	MainShellDlg* m_dlg;
	ULONG m_refCount;

	ShellNavHandler(MainShellDlg* dlg) : m_dlg(dlg), m_refCount(1) {}

	ULONG STDMETHODCALLTYPE AddRef() override { return ++m_refCount; }
	ULONG STDMETHODCALLTYPE Release() override {
		ULONG count = --m_refCount;
		if (count == 0) delete this;
		return count;
	}
	HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
		if (riid == IID_IUnknown || riid == IID_ICoreWebView2NavigationCompletedEventHandler) {
			*ppv = static_cast<ICoreWebView2NavigationCompletedEventHandler*>(this);
			AddRef();
			return S_OK;
		}
		*ppv = nullptr;
		return E_NOINTERFACE;
	}
	HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender, ICoreWebView2NavigationCompletedEventArgs* args) override {
		if (m_dlg && ::IsWindow(m_dlg->m_hWnd)) {
			::PostMessage(m_dlg->m_hWnd, WM_SHELL_READY, 0, 0);
		}
		return S_OK;
	}
};

MainShellDlg::MainShellDlg(CWnd* pParent)
	: CBaseDialog(MainShellDlg::IDD, pParent)
{
	m_controller = nullptr;
	m_webView = nullptr;
	m_env = nullptr;
	m_webInitAttempts = 0;
	m_pageReady = false;
	m_minPin = false;
	m_lastCallId = PJSUA_INVALID_ID;
	m_feedbackOffset = 0;
}

MainShellDlg::~MainShellDlg(void)
{
	if (m_controller) {
		ICoreWebView2Controller* ctrl = static_cast<ICoreWebView2Controller*>(m_controller);
		ctrl->Close();
		ctrl->Release();
		m_controller = nullptr;
	}
	if (m_webView) {
		static_cast<ICoreWebView2*>(m_webView)->Release();
		m_webView = nullptr;
	}
	if (m_env) {
		static_cast<ICoreWebView2Environment*>(m_env)->Release();
		m_env = nullptr;
	}
}

void MainShellDlg::DoDataExchange(CDataExchange* pDX)
{
	CBaseDialog::DoDataExchange(pDX);
}

BEGIN_MESSAGE_MAP(MainShellDlg, CBaseDialog)
	ON_WM_SIZE()
	ON_WM_CLOSE()
	ON_WM_SYSCOMMAND()
	ON_WM_TIMER()
	ON_MESSAGE(WM_SHELL_READY, &MainShellDlg::OnShellReady)
	ON_MESSAGE(WM_SHELL_MESSAGE, &MainShellDlg::OnShellMessage)
	ON_MESSAGE(WM_SHELL_HISTORY, &MainShellDlg::OnShellHistory)
	ON_MESSAGE(WM_SHELL_FEEDBACK_RESULT, &MainShellDlg::OnShellFeedbackResult)
	ON_MESSAGE(WM_SHELL_MISSED_RESULT, &MainShellDlg::OnShellMissedResult)
	ON_MESSAGE(WM_SHELL_MISSED_ACTION, &MainShellDlg::OnShellMissedAction)
	ON_MESSAGE(WM_SHELL_ALLDAY_RESULT, &MainShellDlg::OnShellAllDayOverrideResult)
	ON_MESSAGE(WM_SHELL_FEEDBACK_MY, &MainShellDlg::OnShellFeedbackMy)
	ON_MESSAGE(WM_SHELL_FEEDBACK_ACTION, &MainShellDlg::OnShellFeedbackAction)
	ON_MESSAGE(WM_SHELL_CALLER_INFO, &MainShellDlg::OnShellCallerInfo)
	ON_MESSAGE(WM_SHELL_AGENTS_RESULT, &MainShellDlg::OnShellAgents)
	ON_MESSAGE(WM_SHELL_XFER_SLOT_RESULT, &MainShellDlg::OnShellXferSlot)
END_MESSAGE_MAP()

// The version belongs on screen: beta and stable builds sit side by side during
// testing, and a build that cannot be identified cannot be reported on.
static CString ShellWindowTitle()
{
	CString title = _T(_GLOBAL_NAME_NICE);
	title.AppendFormat(_T(" %s"), (LPCTSTR)_T(_GLOBAL_VERSION));
	return title;
}

BOOL MainShellDlg::OnInitDialog()
{
	CBaseDialog::OnInitDialog();

	TranslateDialog(this->m_hWnd);

	HICON hIcon = AfxGetApp()->LoadIcon(IDR_MAINFRAME);
	SetIcon(hIcon, TRUE);
	SetIcon(hIcon, FALSE);

	SetWindowText(ShellWindowTitle());

	SetClassLongPtr(m_hWnd, GCLP_HBRBACKGROUND, (LONG_PTR)CreateSolidBrush(MAXCALL_SURFACE));

	BOOL darkMode = TRUE;
	DwmSetWindowAttribute(m_hWnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &darkMode, sizeof(darkMode));
	COLORREF titleColor = MAXCALL_TEAL;
	DwmSetWindowAttribute(m_hWnd, DWMWA_CAPTION_COLOR, &titleColor, sizeof(titleColor));
	COLORREF txtColor = MAXCALL_WHITE;
	DwmSetWindowAttribute(m_hWnd, DWMWA_TEXT_COLOR, &txtColor, sizeof(txtColor));

	InitWebView2();

	return TRUE;
}

void MainShellDlg::RetryWebView()
{
	if (m_webInitAttempts >= 5) {
		return;
	}
	m_webInitAttempts++;
	if (m_env) {
		static_cast<ICoreWebView2Environment*>(m_env)->Release();
		m_env = nullptr;
	}
	Sleep(600);
	InitWebView2();
}

void MainShellDlg::InitWebView2()
{
	EnsureWebView2RuntimeExecutable();
	ShellEnvCallback* cb = new ShellEnvCallback(this);
	CreateCoreWebView2Environment(cb);
}

// ShellEnvCallback implementation
HRESULT ShellEnvCallback::Invoke(HRESULT result, ICoreWebView2Environment* env)
{
	if (SUCCEEDED(result) && env) {
		m_dlg->m_env = env;
		env->AddRef();

		ShellCtrlCallback* ctrlCb = new ShellCtrlCallback(m_dlg);
		env->CreateCoreWebView2Controller(m_dlg->m_hWnd, ctrlCb);
		ctrlCb->Release();
	}
	return S_OK;
}

// ShellCtrlCallback implementation
HRESULT ShellCtrlCallback::Invoke(HRESULT result, ICoreWebView2Controller* controller)
{
	if (SUCCEEDED(result) && controller) {
		m_dlg->m_controller = controller;
		controller->AddRef();

		RECT bounds;
		m_dlg->GetClientRect(&bounds);
		controller->put_Bounds(bounds);

		ICoreWebView2* wv = nullptr;
		controller->get_CoreWebView2(&wv);
		if (wv) {
			m_dlg->m_webView = wv;

			ICoreWebView2Settings* settings = nullptr;
			wv->get_Settings(&settings);
			if (settings) {
				settings->put_IsWebMessageEnabled(TRUE);
				settings->Release();
			}

			EventRegistrationToken token;
			wv->add_WebMessageReceived(
				new ShellMsgHandler(m_dlg),
				&token);

			EventRegistrationToken navToken;
			wv->add_NavigationCompleted(
				new ShellNavHandler(m_dlg),
				&navToken);

			HRSRC hRes = FindResource(NULL, MAKEINTRESOURCE(IDR_MAIN_SHELL_HTML), RT_RCDATA);
			if (hRes) {
				HGLOBAL hData = LoadResource(NULL, hRes);
				if (hData) {
					DWORD size = SizeofResource(NULL, hRes);
					char* data = (char*)LockResource(hData);
					if (data) {
						int wideLen = MultiByteToWideChar(CP_UTF8, 0, data, size, NULL, 0);
						if (wideLen > 0) {
							CStringW htmlStr;
							MultiByteToWideChar(CP_UTF8, 0, data, size, htmlStr.GetBuffer(wideLen), wideLen);
							htmlStr.ReleaseBuffer(wideLen);
							wv->NavigateToString(htmlStr.GetString());
						}
						UnlockResource(hData);
					}
				}
				FreeResource(hRes);
			}
			// لا نرسل WM_SHELL_READY هنا — ShellNavHandler هو من يرسله بعد اكتمال التحميل
		}
	}
	else if (result == E_ABORT) {
		m_dlg->RetryWebView();
	}
	return S_OK;
}

LRESULT MainShellDlg::OnShellReady(WPARAM wParam, LPARAM lParam)
{
	FILE* dbg = fopen("maxcall_debug.log", "a");
	if (dbg) { fprintf(dbg, "shell: webview-ready\n"); fclose(dbg); }
	m_pageReady = true;
	PushSnapshot();
	return 0;
}

LRESULT MainShellDlg::OnShellMessage(WPARAM wParam, LPARAM lParam)
{
	CString* msg = reinterpret_cast<CString*>(lParam);
	if (msg) {
		ProcessShellMessage(*msg);
		delete msg;
	}
	return 0;
}

pjsua_call_id MainShellDlg::ResolveCallId(int requested)
{
	if (pjsua_var.state != PJSUA_STATE_RUNNING) {
		return PJSUA_INVALID_ID;
	}
	if (requested >= 0 && requested < (int)PJSUA_MAX_CALLS && pjsua_call_is_active(requested)) {
		return requested;
	}
	// The modern shell has no selected Messages tab — remember the last call it
	// showed instead of falling through to the legacy tab-based lookup.
	if (m_lastCallId >= 0 && m_lastCallId < (int)PJSUA_MAX_CALLS
		&& pjsua_call_is_active(m_lastCallId)) {
		return m_lastCallId;
	}
	if (mainDlg && IsWindow(mainDlg->m_hWnd)) {
		pjsua_call_id current = mainDlg->CurrentCallId();
		if (current >= 0 && current < (int)PJSUA_MAX_CALLS && pjsua_call_is_active(current)) {
			return current;
		}
	}
	return PJSUA_INVALID_ID;
}

static CString CallRemoteDigits(pjsua_call_id id)
{
	CString digits;
	pjsua_call_info info;
	if (pjsua_call_get_info(id, &info) != PJ_SUCCESS) {
		return digits;
	}
	CString remote = MSIP::PjToStr(&info.remote_info, TRUE);
	SIPURI sipuri;
	MSIP::ParseSIPURI(remote, &sipuri);
	CString number = !sipuri.user.IsEmpty() ? sipuri.user : sipuri.domain;
	for (int i = 0; i < number.GetLength(); ++i) {
		TCHAR ch = number[i];
		if (ch >= _T('0') && ch <= _T('9')) {
			digits += ch;
		}
	}
	return digits.GetLength() >= 4 ? digits : _T("");
}

void MainShellDlg::ProcessShellMessage(CString& message)
{
	if (!mainDlg || !IsWindow(mainDlg->m_hWnd)) {
		return;
	}
	Json::Value root;
	Json::Reader reader;
	std::string utf8 = CT2A(message, CP_UTF8);
	if (!reader.parse(utf8, root)) {
		return;
	}
	CString action = JsStringToCString(root["action"]);

	FILE* dbg = fopen("maxcall_debug.log", "a");
	if (dbg) { fprintf(dbg, "shell: %ls\n", (LPCTSTR)action); fclose(dbg); }

	if (action == _T("shellReady") || action == _T("getData")) {
		m_pageReady = true;
		PushSnapshot();
		PushContacts();
		PushAccount();
		FetchHistory();
		FetchAvailableAgents();
		// عدد المهام على تبويب تاسك — يُجلب مع اللقطة ليظهر العداد فور
		// إقلاع التطبيق بلا فتح التبويب.
		FetchFeedbackQueue();
		FetchFeedbackMy();
		return;
	}
	if (action == _T("openSoundSettings")) {
		PushSoundDevices();
		return;
	}
	if (action == _T("openAllDayOverride")) {
		FetchAllDayOverride();
		return;
	}
	if (action == _T("setAllDayOverride")) {
		bool on = root.isMember("on") ? root["on"].asBool() : false;
		SetAllDayOverride(on);
		return;
	}
	if (action == _T("refreshAllDayOverride")) {
		FetchAllDayOverride();
		return;
	}
	if (action == _T("setSoundDevice")) {
		CString kind = JsStringToCString(root["kind"]);
		CString name = JsStringToCString(root["name"]);
		if (kind == _T("ring")) {
			accountSettings.audioRingDevice = name;
		}
		else if (kind == _T("input")) {
			accountSettings.audioInputDevice = name;
		}
		else {
			accountSettings.audioOutputDevice = name;
		}
		accountSettings.SettingsSave();
		if (mainDlg && IsWindow(mainDlg->m_hWnd)) {
			mainDlg->UpdateSoundDevicesIds();
			int dev = kind == _T("ring") ? msip_audio_ring :
				(kind == _T("input") ? msip_audio_input : msip_audio_output);
			msip_set_sound_device(dev, true);
			// onPlayerPlay() hardcodes the ringtone to the ringing device.
			// Call PlayerPlay directly with inCall=true for the Call output
			// test so the tone follows the device the user just selected.
			mainDlg->PlayerPlay(accountSettings.pathExe + _T("\\res\\ring.wav"),
				false, kind == _T("call"), false);
			KillTimer(5);
			SetTimer(5, 1000, NULL);
		}
		PushSoundDevices();
		return;
	}
	if (action == _T("playMissedAlert")) {
		// Play ring.wav ONCE on the Ringing device (#8088 -> msip_audio_ring),
		// as a short beep pulse for overdue missed tasks.
		FILE* fp = fopen("maxcall_debug.log", "a");
		if (fp) {
			fprintf(fp, "[missed-alert] playMissedAlert called, mainDlg=%p, pathExe='%ls'\n",
				mainDlg, (LPCSTR)CStringA(accountSettings.pathExe));
			fclose(fp);
		}
		if (mainDlg && IsWindow(mainDlg->m_hWnd)) {
			mainDlg->PlayerPlay(accountSettings.pathExe + _T("\\res\\ring.wav"),
				true, false, false);
			if (fp) {
				fprintf(fp, "[missed-alert] PlayerPlay invoked\n");
				fclose(fp);
			}
		}
		else {
			if (fp) {
				fprintf(fp, "[missed-alert] mainDlg NULL or window not ready\n");
				fclose(fp);
			}
		}
		return;
	}
	if (action == _T("stopMissedAlert")) {
		if (mainDlg && IsWindow(mainDlg->m_hWnd)) {
			mainDlg->PlayerStop();
		}
		return;
	}
	if (action == _T("uiLog")) {
		CString logMsg = JsStringToCString(root["text"]);
		FILE* fp = fopen("maxcall_debug.log", "a");
		if (fp) {
			fprintf(fp, "[ui] %ls\n", (LPCTSTR)logMsg);
			fclose(fp);
		}
		return;
	}
	if (action == _T("openSettings")) {
		mainDlg->OnMenuSettings();
		return;
	}
	if (action == _T("checkUpdate")) {
		mainDlg->CheckForUpdates(true);
		return;
	}
	if (action == _T("installUpdate")) {
		mainDlg->InstallUpdate();
		return;
	}
	if (action == _T("dismissUpdate")) {
		mainDlg->DismissUpdate();
		return;
	}
	if (action == _T("quitApp")) {
		mainDlg->OnMenuExit();
		return;
	}
	if (action == _T("minimizeApp")) {
		// التصغير يثبّت النافذة تلقائياً حتى لا تضيع بين النوافذ،
		// والتكبير يعيد حالة التثبيت السابقة (انظر OnSize).
		if (!accountSettings.alwaysOnTop) {
			m_minPin = true;
			accountSettings.alwaysOnTop = 1;
			SetWindowPos(&wndTopMost, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
			PushPinState(true);
		}
		ShowWindow(SW_MINIMIZE);
		return;
	}
	if (action == _T("openPopup")) {
		CString number = JsStringToCString(root["number"]);
		number.Trim();
		if (!number.IsEmpty()) {
			CString name = mainDlg->pageContacts
				? mainDlg->pageContacts->GetNameByNumber(number) : _T("");
			mainDlg->ShowCrmPopup(number, name, PJSUA_INVALID_ID);
		}
		return;
	}
	if (action == _T("pinToggle")) {
		bool on = root.isMember("on") ? root["on"].asBool() : !accountSettings.alwaysOnTop;
		accountSettings.alwaysOnTop = on ? 1 : 0;
		mainDlg->AccountSettingsPendingSave();
		SetWindowPos(on ? &wndTopMost : &wndNoTopMost, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
		PushPinState(on);
		return;
	}
	if (action == _T("makeCall")) {
		CString number = JsStringToCString(root["number"]);
		number.Trim();
		if (!number.IsEmpty()) {
			// Optional task tag echoed back with the call outcome (fb:<id>, mc:<id>).
			m_callTag = JsStringToCString(root["tag"]);
			m_callTag.Trim();
			mainDlg->MakeCall(number);
		}
		return;
	}
	if (action == _T("hangup")) {
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		if (id != PJSUA_INVALID_ID) {
			msip_call_hangup_fast(id);
		}
		return;
	}
	if (action == _T("answer")) {
		// الرد المباشر على المكالمة (CommandCallAnswer يعتمد على نافذة
		// الرنين الأصلية وهي معطلة في الوضع الحديث)
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		if (id != PJSUA_INVALID_ID) {
			// Route through onCallAnswer so multiCallMode holds current + never merges.
			msip_call_answer(id);
		}
		else {
			mainDlg->CommandCallAnswer();
		}
		return;
	}
	if (action == _T("hold")) {
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		if (id != PJSUA_INVALID_ID && root.isMember("on")) {
			pjsua_call_info info;
			if (pjsua_call_get_info(id, &info) == PJ_SUCCESS) {
				if (root["on"].asBool()) {
					msip_call_hold(&info);
				}
				else {
					msip_call_unhold(&info);
					if (accountSettings.multiCallMode) {
						// resume => only this call active; others held, no merge
						msip_focus_call(id);
					}
				}
			}
		}
		return;
	}
	if (action == _T("transfer")) {
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		CString target = JsStringToCString(root["target"]);
		target.Trim();
		if (id == PJSUA_INVALID_ID) {
			PushMessage(_T("Transfer"), _T("No active call to transfer"));
			return;
		}
		if (target.IsEmpty()) {
			PushMessage(_T("Transfer"), _T("Enter a number to transfer to"));
			return;
		}
		DoTransfer(id, target, false);
		return;
	}
	if (action == _T("refreshAgents")) {
		FetchAvailableAgents();
		return;
	}
	if (action == _T("uiLog")) {
		CString text = JsStringToCString(root["text"]);
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) { fprintf(f, "[ui] %ls\n", (LPCTSTR)text); fclose(f); }
		return;
	}
	if (action == _T("transferMany")) {
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		if (id == PJSUA_INVALID_ID) {
			PushMessage(_T("Transfer"), _T("No active call to transfer"));
			return;
		}
		CString targets;
		if (root.isMember("targets") && root["targets"].isArray()) {
			for (unsigned i = 0; i < root["targets"].size(); ++i) {
				CString ext = JsStringToCString(root["targets"][i]);
				ext.Trim();
				for (int c = 0; c < ext.GetLength(); ++c) {
					if (ext[c] < _T('0') || ext[c] > _T('9')) {
						ext.Empty();
						break;
					}
				}
				if (!ext.IsEmpty()) {
					if (!targets.IsEmpty()) targets += _T(",");
					targets += ext;
				}
			}
		}
		if (targets.IsEmpty()) {
			PushMessage(_T("Transfer"), _T("Enter a valid transfer destination"));
			return;
		}

		CString username = accountSettings.agentLoginName;
		if (username.IsEmpty()) username = accountSettings.account.username;
		CString password = accountSettings.account.password;
		if (username.IsEmpty() || password.IsEmpty()) {
			PushMessage(_T("Transfer"), _T("Agent credentials are missing"));
			return;
		}
		CString origin = accountSettings.account.username;
		origin.Trim();
		CString caller = CallRemoteDigits(id);
		CString postData;
		postData = _T("targets=") + targets + _T("&origin=") + origin +
			_T("&caller=") + caller;
		// WinInet sends the body verbatim; without this header Flask never
		// parses targets/origin/caller and rejects the request with 400.
		CString headers = _T("Content-Type: application/x-www-form-urlencoded\r\nAuthorization: ")
			+ MakeBasicAuthHeader(username, password);
		URLGetAsync(_T("http://maxcall.local:3001/api/transfer/group"), m_hWnd,
			WM_SHELL_XFER_SLOT_RESULT, true, postData, headers, _T(""), _T(""),
			(void*)(INT_PTR)id);
		PushMessage(_T("Transfer"), _T("Preparing group transfer..."));
		return;
	}
	if (action == _T("sendDTMF")) {
		pjsua_call_id id = ResolveCallId(JsInt(root["callId"], -1));
		CString digit = JsStringToCString(root["digit"]);
		digit.Trim();
		if (id != PJSUA_INVALID_ID && !digit.IsEmpty()) {
			msip_call_dial_dtmf(id, digit.Left(1));
		}
		return;
	}
	if (action == _T("setPresence")) {
		CString status = JsStringToCString(root["status"]);
		if (status == _T("offline")) {
			mainDlg->PublishStatus(false);
		}
		else if (status == _T("busy")) {
			mainDlg->SwitchDND(1);
			mainDlg->PublishStatus(true);
		}
		else {
			// available / away — لا توجد واجهة Away مميزة، ننشر متاحاً
			mainDlg->SwitchDND(0);
			mainDlg->PublishStatus(true);
		}
		return;
	}
	if (action == _T("feedbackQueue")) {
		FetchFeedbackQueue(JsInt(root["offset"], 0));
		return;
	}
	if (action == _T("history")) {
		FetchHistory();
		return;
	}
	if (action == _T("feedbackMy")) {
		FetchFeedbackMy();
		return;
	}
	if (action == _T("missedTasks")) {
		FetchMissedTasks();
		return;
	}
	if (action == _T("missedAttempt")) {
		CString taskId = JsStringToCString(root["taskId"]);
		taskId.Trim();
		if (taskId.IsEmpty()) {
			return;
		}
		CString username = accountSettings.agentLoginName;
		if (username.IsEmpty()) username = accountSettings.account.username;
		CString password = accountSettings.account.password;
		if (username.IsEmpty() || password.IsEmpty()) {
			return;
		}
		CString headers = _T("Content-Type: application/x-www-form-urlencoded\r\nAuthorization: ")
			+ MakeBasicAuthHeader(username, password);
		CString postData;
		postData.Format(_T("counted=%d&duration_sec=%d"),
			root.isMember("counted") ? root["counted"].asInt() : 1,
			root.isMember("duration_sec") ? root["duration_sec"].asInt() : 0);
		CString url;
		url.Format(_T("http://maxcall.local:3001/api/missed-tasks/%s/attempt"), (LPCTSTR)taskId);
		URLGetAsync(url, m_hWnd, WM_SHELL_MISSED_ACTION, true, postData, headers);
		return;
	}
	if (action == _T("missedClaim")) {
		CString taskId = JsStringToCString(root["taskId"]);
		taskId.Trim();
		if (taskId.IsEmpty()) {
			return;
		}
		CString username = accountSettings.agentLoginName;
		if (username.IsEmpty()) username = accountSettings.account.username;
		CString password = accountSettings.account.password;
		if (username.IsEmpty() || password.IsEmpty()) {
			ExecuteShellScript(_T("onClaimFail('mc', '") + EscapeJs(taskId) + _T("')"));
			return;
		}
		CString headers = _T("Content-Type: application/json\r\nAuthorization: ")
			+ MakeBasicAuthHeader(username, password);
		CString url;
		url.Format(_T("http://maxcall.local:3001/api/missed-tasks/%s/claim"), (LPCTSTR)taskId);
		m_pendingMissedClaimId = taskId;
		URLGetAsync(url, m_hWnd, WM_SHELL_MISSED_ACTION, true, _T("{}"), headers);
		return;
	}
	// الإجراءات (ادعاء / استجابة / تخطي) كلها POST على نفس النقاط، فتشترك في
	// نفس بيانات الموظف ونفس ترويسة Basic auth.
	if (action == _T("feedbackClaim") || action == _T("feedbackRespond") || action == _T("feedbackSkip")) {
		CString taskId = JsStringToCString(root["taskId"]);
		taskId.Trim();
		if (taskId.IsEmpty()) {
			return;
		}
		CString username = accountSettings.agentLoginName;
		if (username.IsEmpty()) username = accountSettings.account.username;
		CString password = accountSettings.account.password;
		if (username.IsEmpty() || password.IsEmpty()) {
			FILE* fp = fopen("maxcall_debug.log", "a");
			if (fp) { fprintf(fp, "shell: feedback action skipped - no agent credentials\n"); fclose(fp); }
			if (action == _T("feedbackClaim")) {
				ExecuteShellScript(_T("onClaimFail('fb', '") + EscapeJs(taskId) + _T("')"));
			}
			return;
		}
		// JSON body: form encoding broke on comments containing &, = or Arabic,
		// and the server parses JSON reliably.
		CString headers = _T("Content-Type: application/json\r\nAuthorization: ")
			+ MakeBasicAuthHeader(username, password);

		CString url;
		Json::Value body(Json::objectValue);
		if (action == _T("feedbackClaim")) {
			url.Format(_T("http://maxcall.local:3001/api/feedback/task/%s/claim"), (LPCTSTR)taskId);
			// The shell dials only after the server confirms (onClaimOk).
			m_pendingFeedbackClaimId = taskId;
		}
		else if (action == _T("feedbackRespond")) {
			CString outcome = JsStringToCString(root["outcome"]);
			outcome.Trim();
			body["outcome"] = std::string((LPCSTR)CT2A(outcome, CP_UTF8));
			if (root.isMember("score")) {
				body["score"] = root["score"].asInt();
			}
			if (root.isMember("categories")) {
				CString categories = JsStringToCString(root["categories"]);
				body["categories"] = std::string((LPCSTR)CT2A(categories, CP_UTF8));
			}
			if (root.isMember("comment")) {
				CString comment = JsStringToCString(root["comment"]);
				body["comment"] = std::string((LPCSTR)CT2A(comment, CP_UTF8));
			}
			if (root.isMember("duration_sec")) {
				body["duration_sec"] = root["duration_sec"].asInt();
			}
			if (root.isMember("next_attempt_at")) {
				CString nextAttempt = JsStringToCString(root["next_attempt_at"]);
				body["next_attempt_at"] = std::string((LPCSTR)CT2A(nextAttempt, CP_UTF8));
			}
			url.Format(_T("http://maxcall.local:3001/api/feedback/task/%s/respond"), (LPCTSTR)taskId);
		}
		else {
			CString reason = JsStringToCString(root["reason"]);
			body["reason"] = std::string((LPCSTR)CT2A(reason, CP_UTF8));
			url.Format(_T("http://maxcall.local:3001/api/feedback/task/%s/skip"), (LPCTSTR)taskId);
		}
		Json::FastWriter writer;
		CString postData(CA2T(writer.write(body).c_str(), CP_UTF8));
		URLGetAsync(url, m_hWnd, WM_SHELL_FEEDBACK_ACTION, true, postData, headers);
	}
}

void MainShellDlg::DoTransfer(pjsua_call_id id, const CString& target, bool skipTransform)
{
	// Build the REFER destination exactly like an outbound call does. Group
	// transfer slots are already final PBX extensions, so they skip dialPlan
	// rewriting; ordinary numbers keep the previous formatting.
	CString commands;
	CString formatted = FormatNumber(target, &commands, skipTransform);
	int scheme = formatted.Find(_T("sip:"));
	int at = formatted.Find(_T('@'));
	if (scheme != -1 && at == scheme + 4) {
		formatted = target;
	}
	pjsua_acc_id acc_id = PJSUA_INVALID_ID;
	pj_str_t pj_uri;
	if (!SelectSIPAccount(formatted, acc_id, pj_uri)) {
		PushMessage(_T("Transfer"), _T("No SIP account available for transfer"));
		return;
	}
	pj_status_t status = pjsua_call_xfer(id, &pj_uri, NULL);
	if (status == PJ_SUCCESS) {
		CString message;
		message.Format(_T("Transferring to %s..."), (LPCTSTR)target);
		PushMessage(_T("Transfer"), message);
	}
	else {
		char error[PJ_ERR_MSG_SIZE];
		pj_strerror(status, error, sizeof(error));
		CString message;
		message.Format(_T("Transfer failed: %s"), error);
		PushMessage(_T("Transfer"), message);
	}
}

void MainShellDlg::ExecuteShellScript(const CString& js)
{
	if (!m_webView || !m_pageReady || !IsWindow(m_hWnd)) {
		return;
	}
	FILE* dbg = fopen("maxcall_debug.log", "a");
	if (dbg) {
		CString preview = js.Left(80);
		fprintf(dbg, "shell-tx: %ls\n", (LPCTSTR)preview);
		fclose(dbg);
	}
	ICoreWebView2* wv = static_cast<ICoreWebView2*>(m_webView);
	if (wv) {
		CStringW wJs(js);
		wv->ExecuteScript(wJs.GetString(), nullptr);
	}
}

void MainShellDlg::PushRegState(bool registered, const CString& message)
{
	CString js;
	js.Format(_T("onRegState(%s, '%s')"),
		registered ? _T("true") : _T("false"), EscapeJs(message));
	ExecuteShellScript(js);
}

// X/quit button: shown for manual login, hidden while logged in via the extension.
void MainShellDlg::SetQuitVisible(bool visible)
{
	CString js;
	js.Format(_T("onQuitVisible(%s)"), visible ? _T("true") : _T("false"));
	ExecuteShellScript(js);
}

void MainShellDlg::BringToFront()
{
	// رفع النافذة بدل فتح نافذة بيانات المتصل. SetForegroundWindow وحده يفشل
	// عندما تكون العملية في الخلفية (قفل التركيز في ويندوز)، لذلك نمرّر بطقتين
	// موثّقتين على Win7: topmost مؤقت ثم AttachThreadInput مع نافذة التركيز.
	if (IsIconic()) {
		ShowWindow(SW_RESTORE);
	}
	else {
		ShowWindow(SW_SHOWNORMAL);
	}
	SetWindowPos(&wndTopMost, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
	SetWindowPos(&wndNoTopMost, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);

	HWND foreground = ::GetForegroundWindow();
	DWORD foregroundThread = foreground ? ::GetWindowThreadProcessId(foreground, NULL) : 0;
	DWORD currentThread = ::GetCurrentThreadId();
	bool attached = false;
	if (foregroundThread && foregroundThread != currentThread) {
		attached = ::AttachThreadInput(currentThread, foregroundThread, TRUE) != FALSE;
	}
	::BringWindowToTop(m_hWnd);
	::SetForegroundWindow(m_hWnd);
	if (attached) {
		::AttachThreadInput(currentThread, foregroundThread, FALSE);
	}

	// إن لم ينجح التركيز فليومض زر النافذة في شريط المهام حتى يُنتبه للمكالمة.
	if (::GetForegroundWindow() != m_hWnd) {
		FLASHWINFO flash;
		flash.cbSize = sizeof(flash);
		flash.hwnd = m_hWnd;
		flash.dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG;
		flash.uCount = 0;
		flash.dwTimeout = 0;
		::FlashWindowEx(&flash);
	}
}

void MainShellDlg::PushIncomingCall(const CString& number, const CString& name, pjsua_call_id call_id, const CString& callKey)
{
	CString js;
	js.Format(_T("onIncomingCall('%s', '%s', %d, '%s')"),
		EscapeJs(number), EscapeJs(name), call_id, EscapeJs(callKey));
	ExecuteShellScript(js);
	{
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) {
			fprintf(f, "[call] shell incoming id=%d key=%ls\n", call_id, (LPCTSTR)callKey);
			fclose(f);
		}
	}
	FetchCallerInfo(call_id, number);
}

void MainShellDlg::SendIncomingInfo(pjsua_call_id call_id, const CString& json)
{
	CString js;
	js.Format(_T("onIncomingInfo(%d, '%s')"), call_id, EscapeJs(json));
	ExecuteShellScript(js);
}

void MainShellDlg::FetchCallerInfo(pjsua_call_id call_id, const CString& number)
{
	// نفس بيانات Tasks: الاسم بعد norm_name والعمر/الجنس/الجنسية المخزّنة.
	// الطلب غير متزامن حتى لا يتجمّد صوت الرنين أو الواجهة.
	CString digits;
	for (int i = 0; i < number.GetLength(); ++i) {
		TCHAR ch = number[i];
		if (ch >= _T('0') && ch <= _T('9')) {
			digits += ch;
		}
	}
	if (digits.GetLength() < 4) {
		SendIncomingInfo(call_id, _T("{}"));
		return;
	}
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) {
		SendIncomingInfo(call_id, _T("{}"));
		return;
	}

	CString url;
	url.Format(_T("http://maxcall.local:3001/api/his/caller-brief/%s"), (LPCTSTR)digits);
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(url, m_hWnd, WM_SHELL_CALLER_INFO, false, _T(""), headers,
		_T(""), _T(""), (void*)(INT_PTR)call_id);
}

LRESULT MainShellDlg::OnShellCallerInfo(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		pjsua_call_id call_id = (pjsua_call_id)(INT_PTR)result->userData;
		if (result->statusCode >= 200 && result->statusCode < 300 && !result->body.IsEmpty()) {
			wchar_t* ucs2 = NULL;
			Utf8DecodeCP((char*)(LPCSTR)result->body, CP_UTF8, &ucs2);
			if (ucs2) {
				CString info(ucs2);
				free(ucs2);
				SendIncomingInfo(call_id, info);
			}
			else {
				SendIncomingInfo(call_id, _T("{}"));
			}
		}
		else {
			SendIncomingInfo(call_id, _T("{}"));
		}
		delete result;
	}
	return 0;
}

void MainShellDlg::PushCallState(pjsua_call_id call_id, const CString& state, const CString& number, const CString& name)
{
	// تخزين مؤقت: أحداث التعليق تصل بلا رقم/اسم فنعيد استخدام آخر قيم معروفة
	if (!number.IsEmpty()) {
		m_lastCallId = call_id;
		m_lastNumber = number;
		m_lastName = name;
	}
	CString showNumber = number;
	CString showName = name;
	if (showNumber.IsEmpty() && call_id == m_lastCallId) {
		showNumber = m_lastNumber;
		showName = m_lastName;
	}
	if (state == _T("ended") && call_id == m_lastCallId) {
		m_lastCallId = PJSUA_INVALID_ID;
		m_lastNumber.Empty();
		m_lastName.Empty();
		// تحديث سجل السيرفر بعد الإنهاء مباشرة
		SetTimer(2, 1500, NULL);
	}
	CString js;
	js.Format(_T("onCallState(%d, '%s', '%s', '%s')"),
		call_id, state, EscapeJs(showNumber), EscapeJs(showName));
	ExecuteShellScript(js);
}

void MainShellDlg::PushCallOutcome(const CString& number, bool answered, bool localHangup)
{
	// The web shell decides what an ended call means for the task it started:
	// answered -> rating card, remote no-answer -> count an attempt,
	// agent hangup during ringing -> count nothing.
	CString tag = m_callTag;
	m_callTag.Empty();
	CString js;
	js.Format(_T("onCallOutcome('%s', '%s', %s, %s)"),
		EscapeJs(tag), EscapeJs(number),
		answered ? _T("true") : _T("false"),
		localHangup ? _T("true") : _T("false"));
	ExecuteShellScript(js);
}

void MainShellDlg::PushMessage(const CString& from, const CString& text)
{
	CString js;
	js.Format(_T("onMessage('%s', '%s')"), EscapeJs(from), EscapeJs(text));
	ExecuteShellScript(js);
}

void MainShellDlg::PushContacts()
{
	if (!mainDlg || !IsWindow(mainDlg->m_hWnd) || !mainDlg->pageContacts) {
		return;
	}
	Json::Value arr(Json::arrayValue);
	POSITION pos = mainDlg->pageContacts->contacts.GetHeadPosition();
	while (pos) {
		Contact* c = mainDlg->pageContacts->contacts.GetNext(pos);
		if (!c) {
			continue;
		}
		CString number = c->number;
		if (number.IsEmpty()) {
			number = c->phone;
		}
		if (number.IsEmpty()) {
			number = c->mobile;
		}
		if (number.IsEmpty()) {
			continue;
		}
		CString name = c->name;
		if (name.IsEmpty()) {
			name = number;
		}
		Json::Value item;
		std::string u8num = CT2A(number, CP_UTF8);
		std::string u8name = CT2A(name, CP_UTF8);
		item["number"] = u8num;
		item["name"] = u8name;
		item["presence"] = c->presence ? true : false;
		arr.append(item);
	}
	Json::FastWriter writer;
	std::string json = writer.write(arr);
	// JSON مبني بـ UTF-8 — نحوّله لـ Unicode قبل الحقن في السكربت
	wchar_t* ucs2 = NULL;
	Utf8DecodeCP((char*)json.c_str(), CP_UTF8, &ucs2);
	CString js;
	if (ucs2) {
		js.Format(_T("onContacts('%s')"), EscapeJs(CString(ucs2)));
		free(ucs2);
		ExecuteShellScript(js);
	}
}

void MainShellDlg::PushAccount()
{
	if (pjsua_var.state != PJSUA_STATE_RUNNING || !pjsua_acc_is_valid(account)) {
		return;
	}
	pjsua_acc_info info;
	if (pjsua_acc_get_info(account, &info) != PJ_SUCCESS) {
		return;
	}
	CString uri = MSIP::PjToStr(&info.acc_uri, TRUE);
	SIPURI sipuri;
	MSIP::ParseSIPURI(uri, &sipuri);
	CString user = sipuri.user;
	CString domain = MSIP::RemovePort(sipuri.domain);
	if (user.IsEmpty()) {
		return;
	}
	CString display = accountSettings.account.displayName;
	CString js;
	js.Format(_T("onAccount('%s', '%s', '%s')"),
		EscapeJs(user), EscapeJs(domain), EscapeJs(display));
	ExecuteShellScript(js);
}

void MainShellDlg::PushPinState(bool on)
{
	CString js;
	js.Format(_T("onPinState(%s)"), on ? _T("true") : _T("false"));
	ExecuteShellScript(js);
}

void MainShellDlg::PushUpdateState(int state, const CString& version, int percent, const CString& message)
{
	CString js;
	js.Format(_T("onUpdateState(%d, '%s', %d, '%s')"),
		state, EscapeJs(version), percent, EscapeJs(message));
	ExecuteShellScript(js);
}

void MainShellDlg::FetchHistory()
{
	if (!IsWindow(m_hWnd)) {
		return;
	}
	CString agent = accountSettings.account.username;
	agent.Trim();
	if (agent.IsEmpty()) {
		return;
	}
	CString url;
	url.Format(_T("http://maxcall.local:3001/api/calls/history?agent=%s&limit=50"), (LPCTSTR)agent);
	URLGetAsync(url, m_hWnd, WM_SHELL_HISTORY);
}

LRESULT MainShellDlg::OnShellHistory(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		if (result->statusCode >= 200 && result->statusCode < 300) {
			CStringA bodyA = result->body;
			if (!bodyA.IsEmpty()) {
				wchar_t* ucs2 = NULL;
				Utf8DecodeCP((char*)(LPCSTR)bodyA, CP_UTF8, &ucs2);
				if (ucs2) {
					CString js;
					js.Format(_T("onCallHistory('%s')"), EscapeJs(CString(ucs2)));
					free(ucs2);
					ExecuteShellScript(js);
				}
			}
		}
		delete result;
	}
	return 0;
}

void MainShellDlg::PushSoundDevices()
{
	Json::Value root(Json::objectValue);
	root["ring"] = std::string(CT2A((LPCTSTR)accountSettings.audioRingDevice, CP_UTF8));
	root["call"] = std::string(CT2A((LPCTSTR)accountSettings.audioOutputDevice, CP_UTF8));
	root["input"] = std::string(CT2A((LPCTSTR)accountSettings.audioInputDevice, CP_UTF8));
	Json::Value list(Json::arrayValue);
	unsigned count = PJMEDIA_AUD_MAX_DEVS;
	pjmedia_aud_dev_info devs[PJMEDIA_AUD_MAX_DEVS];
	if (pjsua_enum_aud_devs(devs, &count) == PJ_SUCCESS) {
		for (unsigned i = 0; i < count; ++i) {
			Json::Value item(Json::objectValue);
			item["index"] = (int)i;
			item["name"] = std::string(CT2A(MSIP::PjStrToWideChar(devs[i].name), CP_UTF8));
			item["input"] = devs[i].input_count > 0;
			item["output"] = devs[i].output_count > 0;
			list.append(item);
		}
	}
	root["devices"] = list;
	Json::FastWriter writer;
	std::string utf8 = writer.write(root);
	CString js;
	js.Format(_T("onSoundDevices('%s')"), EscapeJs(CString(CA2T(utf8.c_str(), CP_UTF8))));
	ExecuteShellScript(js);
}

void MainShellDlg::FetchAvailableAgents()
{
	if (!IsWindow(m_hWnd)) {
		return;
	}
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) {
		return;
	}
	{
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) { fprintf(f, "[agents] request as=%ls\n", (LPCTSTR)username); fclose(f); }
	}
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(_T("http://maxcall.local:3001/api/available-agents"), m_hWnd,
		WM_SHELL_AGENTS_RESULT, false, _T(""), headers);
}

LRESULT MainShellDlg::OnShellAgents(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	{
		FILE* f = fopen("maxcall_debug.log", "a");
		if (f) {
			int status = result ? result->statusCode : 0;
			int len = result ? result->body.GetLength() : 0;
			fprintf(f, "[agents] response status=%d len=%d body=%s\n", status, len,
				result ? (LPCSTR)result->body : "");
			fclose(f);
		}
	}
	CString json = _T("{\"ok\":false,\"agents\":[]}");
	if (result && result->statusCode >= 200 && result->statusCode < 300 && !result->body.IsEmpty()) {
		wchar_t* ucs2 = NULL;
		Utf8DecodeCP((char*)(LPCSTR)result->body, CP_UTF8, &ucs2);
		if (ucs2) {
			json = CString(ucs2);
			free(ucs2);
		}
	}
	// Pass the JSON as a JS object literal, not as an escaped string. Quoting
	// and backslash escaping made WebView2 drop the payload on some machines.
	CString js;
	js.Format(_T("onAvailableAgents(%s)"), (LPCTSTR)json);
	ExecuteShellScript(js);
	if (result) delete result;
	return 0;
}

LRESULT MainShellDlg::OnShellXferSlot(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (!result) {
		return 0;
	}
	pjsua_call_id id = (pjsua_call_id)(INT_PTR)result->userData;
	CString error = _T("Group transfer request failed");
	bool done = false;
	if (result->statusCode >= 200 && result->statusCode < 300 && !result->body.IsEmpty()) {
		Json::Value root;
		Json::Reader reader;
		std::string utf8((LPCSTR)result->body);
		if (reader.parse(utf8, root) && root["ok"].asBool()) {
			CString target = JsStringToCString(root["target"]);
			int count = root.isMember("count") ? root["count"].asInt() : 1;
			if (!target.IsEmpty()) {
				CString message;
				message.Format(_T("Ringing %d agent%s..."), count, count == 1 ? _T("") : _T("s"));
				PushMessage(_T("Transfer"), message);
				DoTransfer(id, target, true);
				done = true;
			}
		}
		else if (root.isMember("error")) {
			error = JsStringToCString(root["error"]);
		}
	}
	else if (result->statusCode != 0) {
		CString message;
		message.Format(_T("Group transfer failed (HTTP %d)"), result->statusCode);
		PushMessage(_T("Transfer"), message);
		done = true;
	}
	if (!done) {
		PushMessage(_T("Transfer"), error);
	}
	delete result;
	return 0;
}

void MainShellDlg::FetchFeedbackQueue(int offset)
{
	if (!IsWindow(m_hWnd)) {
		return;
	}
	m_feedbackOffset = offset < 0 ? 0 : offset;
	// نفس بيانات دخول الموظف التي توثّق نداءات HIS: agentLoginName هو الاسم
	// الذي كتبه الموظف عند الدخول (قد يختلف عن داخلة SIP)، وكلمة المرور هي
	// نفسها التي تحقّقها نقطة /api/agent/login.
	//
	// الـ header يُبنى هنا صراحةً لأن تمرير username/password إلى URLGetAsync
	// لا يجعل WinInet يرسل Authorization في الطلب الأول — والنتيجة 401.
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) {
		FILE* fp = fopen("maxcall_debug.log", "a");
		if (fp) { fprintf(fp, "shell: feedbackQueue skipped - no agent credentials\n"); fclose(fp); }
		return;
	}

	CString url;
	url.Format(_T("http://maxcall.local:3001/api/feedback/queue?limit=200&offset=%d"),
		m_feedbackOffset);
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(url, m_hWnd, WM_SHELL_FEEDBACK_RESULT, false, _T(""), headers);
}

void MainShellDlg::FetchFeedbackMy()
{
	if (!IsWindow(m_hWnd)) {
		return;
	}
	// قائمة مهام الموظف قيد العمل (بعد الاتصال وقبل تسجيل النتيجة) — نفس التوثيق.
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) {
		return;
	}

	CString url = _T("http://maxcall.local:3001/api/feedback/my");
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(url, m_hWnd, WM_SHELL_FEEDBACK_MY, false, _T(""), headers);
}

void MainShellDlg::FetchMissedTasks()
{
	if (!IsWindow(m_hWnd)) {
		return;
	}
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) {
		return;
	}
	CString url = _T("http://maxcall.local:3001/api/missed-tasks?status=open&limit=200");
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(url, m_hWnd, WM_SHELL_MISSED_RESULT, false, _T(""), headers);
}

LRESULT MainShellDlg::OnShellMissedResult(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		if (result->statusCode >= 200 && result->statusCode < 300) {
			CStringA bodyA = result->body;
			if (!bodyA.IsEmpty()) {
				wchar_t* ucs2 = NULL;
				Utf8DecodeCP((char*)(LPCSTR)bodyA, CP_UTF8, &ucs2);
				if (ucs2) {
					CString js;
					js.Format(_T("onMissedTasks('%s')"), EscapeJs(CString(ucs2)));
					free(ucs2);
					ExecuteShellScript(js);
				}
			}
			else {
				ExecuteShellScript(_T("onMissedTasks('{\"ok\":false,\"data\":[]}')"));
			}
		}
		else {
			ExecuteShellScript(_T("onMissedTasks('{\"ok\":false,\"data\":[]}')"));
		}
	}
	return 0;
}

LRESULT MainShellDlg::OnShellMissedAction(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		bool ok = result->statusCode >= 200 && result->statusCode < 300;
		if (!m_pendingMissedClaimId.IsEmpty()) {
			CString pending = m_pendingMissedClaimId;
			m_pendingMissedClaimId.Empty();
			CString js;
			js.Format(_T("onClaim%s('mc', '%s')"), ok ? _T("Ok") : _T("Fail"),
				(LPCTSTR)EscapeJs(pending));
			ExecuteShellScript(js);
		}
		if (ok) {
			// A counted attempt may close the task, an uncounted one leaves it.
			FetchMissedTasks();
		}
		delete result;
	}
	return 0;
}

LRESULT MainShellDlg::OnShellFeedbackResult(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		FILE* fp = fopen("maxcall_debug.log", "a");
		if (fp) {
			fprintf(fp, "shell-tx: feedback status=%d body_len=%d\n", result->statusCode, result->body.GetLength());
			fclose(fp);
		}
		if (result->statusCode >= 200 && result->statusCode < 300) {
			CStringA bodyA = result->body;
			if (!bodyA.IsEmpty()) {
				wchar_t* ucs2 = NULL;
				Utf8DecodeCP((char*)(LPCSTR)bodyA, CP_UTF8, &ucs2);
				if (ucs2) {
					CString js;
					js.Format(_T("onFeedbackQueue('%s', %s)"), EscapeJs(CString(ucs2)),
						m_feedbackOffset > 0 ? _T("true") : _T("false"));
					free(ucs2);
					ExecuteShellScript(js);
				}
			}
			else {
				// Keep the spinner/load-more honest even when the request fails.
				CString fail;
				fail.Format(_T("onFeedbackQueue('{\"ok\":false,\"data\":[]}', %s)"),
					m_feedbackOffset > 0 ? _T("true") : _T("false"));
				ExecuteShellScript(fail);
			}
		}
		else {
			CString fail;
			fail.Format(_T("onFeedbackQueue('{\"ok\":false,\"data\":[]}', %s)"),
				m_feedbackOffset > 0 ? _T("true") : _T("false"));
			ExecuteShellScript(fail);
		}
		delete result;
	}
	return 0;
}

LRESULT MainShellDlg::OnShellFeedbackMy(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		if (result->statusCode >= 200 && result->statusCode < 300) {
			CStringA bodyA = result->body;
			if (!bodyA.IsEmpty()) {
				wchar_t* ucs2 = NULL;
				Utf8DecodeCP((char*)(LPCSTR)bodyA, CP_UTF8, &ucs2);
				if (ucs2) {
					CString js;
					js.Format(_T("onFeedbackMy('%s')"), EscapeJs(CString(ucs2)));
					free(ucs2);
					ExecuteShellScript(js);
				}
			}
		}
		delete result;
	}
	return 0;
}

// استجابة إجراء (ادعاء/استجابة/تخطي): جسمها ليس قائمة، فلا تُدفع إلى الواجهة.
// عند النجاح نعيد جلب القائمتين (New وMy) فيتحدّث العدّاد وتنتقل المهمة بينهما
// فوراً بلا أي سباق عرض.
LRESULT MainShellDlg::OnShellFeedbackAction(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		FILE* fp = fopen("maxcall_debug.log", "a");
		if (fp) {
			fprintf(fp, "shell: feedback action status=%d\n", result->statusCode);
			fclose(fp);
		}
		bool ok = result->statusCode >= 200 && result->statusCode < 300;
		if (!m_pendingFeedbackClaimId.IsEmpty()) {
			CString pending = m_pendingFeedbackClaimId;
			m_pendingFeedbackClaimId.Empty();
			CString js;
			js.Format(_T("onClaim%s('fb', '%s')"), ok ? _T("Ok") : _T("Fail"),
				(LPCTSTR)EscapeJs(pending));
			ExecuteShellScript(js);
		}
		if (ok) {
			FetchFeedbackQueue();
			FetchFeedbackMy();
		}
		delete result;
	}
	return 0;
}

void MainShellDlg::OnTimer(UINT_PTR nIDEvent)
{
	if (nIDEvent == 5) {
		KillTimer(5);
		if (mainDlg && IsWindow(mainDlg->m_hWnd)) mainDlg->PlayerStop();
		return;
	}
	if (nIDEvent == 2) {
		KillTimer(2);
		// تحديث السجل بعد انتهاء المكالمة (يُكتب CDR عند الإنهاء)
		FetchHistory();
		return;
	}
	CDialog::OnTimer(nIDEvent);
}

void MainShellDlg::PushSnapshot()
{
	if (!m_pageReady || !mainDlg || !IsWindow(mainDlg->m_hWnd)) {
		return;
	}
	if (pjsua_var.state == PJSUA_STATE_RUNNING) {
		// حالة التسجيل الحالية
		pjsua_acc_id accs[PJSUA_MAX_ACC];
		unsigned count = PJSUA_MAX_ACC;
		bool registered = false;
		if (pjsua_enum_accs(accs, &count) == PJ_SUCCESS) {
			for (unsigned i = 0; i < count; i++) {
				pjsua_acc_info info;
				if (pjsua_acc_get_info(accs[i], &info) == PJ_SUCCESS && info.status == 200) {
					registered = true;
					break;
				}
			}
		}
		PushRegState(registered, registered ? _T("Registered") : _T("Not registered"));
		PushAccount();
		PushContacts();
		PushPinState(accountSettings.alwaysOnTop != 0);
		mainDlg->PushUpdateStateToShell();
		// المكالمة النشطة الحالية إن وجدت (مع حالة التعليق الفعلية)
		pjsua_call_id current = mainDlg->CurrentCallId();
		if (current != PJSUA_INVALID_ID && pjsua_call_is_active(current)) {
			pjsua_call_info info;
			if (pjsua_call_get_info(current, &info) == PJ_SUCCESS) {
				CString num = MSIP::PjToStr(&info.remote_info, TRUE);
				SIPURI sipuri;
				MSIP::ParseSIPURI(num, &sipuri);
				CString shellNum = !sipuri.user.IsEmpty() ? sipuri.user : sipuri.domain;
				CString shellName = mainDlg->pageContacts
					? mainDlg->pageContacts->GetNameByNumber(shellNum) : _T("");
				if (info.state == PJSIP_INV_STATE_CONFIRMED) {
					if (info.media_status == PJSUA_CALL_MEDIA_LOCAL_HOLD
						|| info.media_status == PJSUA_CALL_MEDIA_NONE) {
						PushCallState(current, _T("held"), shellNum, shellName);
					}
					else {
						PushCallState(current, _T("active"), shellNum, shellName);
					}
				}
				else {
					PushCallState(current, _T("ringing"), shellNum, shellName);
				}
			}
		}
	}
}

void MainShellDlg::Restore()
{
	PushSnapshot();
	ShowWindow(SW_SHOWNORMAL);
	SetForegroundWindow();
}

void MainShellDlg::OnClose()
{
	// إخفاء للدرج فقط — النافذة الكلاسيكية لا تظهر أبداً في الوضع الحديث
	ShowWindow(SW_HIDE);
}

void MainShellDlg::OnSysCommand(UINT nID, LPARAM lParam)
{
	if ((nID & 0xFFF0) == SC_CLOSE) {
		ShowWindow(SW_HIDE);
		return;
	}
	CBaseDialog::OnSysCommand(nID, lParam);
}

void MainShellDlg::PostNcDestroy()
{
	// Do NOT call delete this - mainDlg manages lifetime via DestroyWindow
	// Just cleanup WebView2
	if (m_controller) {
		ICoreWebView2Controller* ctrl = static_cast<ICoreWebView2Controller*>(m_controller);
		ctrl->Close();
		ctrl->Release();
		m_controller = nullptr;
	}
	if (m_webView) {
		static_cast<ICoreWebView2*>(m_webView)->Release();
		m_webView = nullptr;
	}
	if (m_env) {
		static_cast<ICoreWebView2Environment*>(m_env)->Release();
		m_env = nullptr;
	}
	CBaseDialog::PostNcDestroy();
}

void MainShellDlg::OnSize(UINT nType, int cx, int cy)
{
	CBaseDialog::OnSize(nType, cx, cy);
	if (m_controller) {
		ICoreWebView2Controller* ctrl = static_cast<ICoreWebView2Controller*>(m_controller);
		RECT bounds;
		GetClientRect(&bounds);
		ctrl->put_Bounds(bounds);
	}
	// إلغاء التثبيت التلقائي بعد التكبير من التصغير
	if (nType == SIZE_RESTORED && m_minPin) {
		m_minPin = false;
		accountSettings.alwaysOnTop = 0;
		mainDlg->AccountSettingsPendingSave();
		SetWindowPos(&wndNoTopMost, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
		PushPinState(false);
	}
}

CString MainShellDlg::EscapeJs(const CString& input)
{
	CString escaped;
	for (int i = 0; i < input.GetLength(); i++) {
		wchar_t c = input[i];
		if (c == L'\'') escaped += _T("\\'");
		else if (c == L'"') escaped += _T("\\\"");
		else if (c == L'\\') escaped += _T("\\\\");
		else if (c == L'\n') escaped += _T("\\n");
		else if (c == L'\r') escaped += _T("\\r");
		else if (c == L'\t') escaped += _T("\\t");
		else if (c < 0x20) escaped.AppendFormat(_T("\\u%04x"), c);
		else escaped += c;
	}
	return escaped;
}

CString MainShellDlg::JsStringToCString(const Json::Value& value)
{
	if (!value.isString()) {
		return _T("");
	}
	std::string utf8 = value.asString();
	wchar_t* ucs2 = NULL;
	Utf8DecodeCP((char*)utf8.c_str(), CP_UTF8, &ucs2);
	CString res;
	if (ucs2) {
		res = ucs2;
		free(ucs2);
	}
	return res;
}

int MainShellDlg::JsInt(const Json::Value& value, int fallback)
{
	if (value.isInt()) {
		return value.asInt();
	}
	if (value.isUInt()) {
		return (int)value.asUInt();
	}
	return fallback;
}



void MainShellDlg::FetchAllDayOverride()
{
	if (!IsWindow(m_hWnd)) { return; }
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) { return; }
	CString url = _T("http://maxcall.local:3001/api/maxcall/all-day-override");
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password);
	URLGetAsync(url, m_hWnd, WM_SHELL_ALLDAY_RESULT, false, _T(""), headers);
}

void MainShellDlg::SetAllDayOverride(bool on)
{
	if (!IsWindow(m_hWnd)) { return; }
	CString username = accountSettings.agentLoginName;
	if (username.IsEmpty()) username = accountSettings.account.username;
	CString password = accountSettings.account.password;
	if (username.IsEmpty() || password.IsEmpty()) { return; }
	CString url = _T("http://maxcall.local:3001/api/maxcall/all-day-override");
	CString headers = _T("Authorization: ") + MakeBasicAuthHeader(username, password) +
		_T("\r\nContent-Type: application/json");
	CString body = on ? _T("{\"always_on\":true}") : _T("{\"always_on\":false}");
	URLGetAsync(url, m_hWnd, WM_SHELL_ALLDAY_RESULT, true, body, headers);
}

LRESULT MainShellDlg::OnShellAllDayOverrideResult(WPARAM wParam, LPARAM lParam)
{
	URLGetAsyncData* result = (URLGetAsyncData*)wParam;
	if (result) {
		if (result->statusCode >= 200 && result->statusCode < 300 && !result->body.IsEmpty()) {
			CStringA bodyA = result->body;
			wchar_t* ucs2 = NULL;
			Utf8DecodeCP((char*)(LPCSTR)bodyA, CP_UTF8, &ucs2);
			if (ucs2) {
				CString js;
				js.Format(_T("onAllDayOverride('%s')"), EscapeJs(CString(ucs2)));
				free(ucs2);
				ExecuteShellScript(js);
			}
		}
		else {
			ExecuteShellScript(_T("onAllDayOverride('{\"ok\":false,\"error\":\"unavailable\"}')"));
		}
	}
	return 0;
}
