#pragma once

#include "resource.h"
#include "BaseDialog.h"
#include <pjsua-lib/pjsua.h>
#include "json.h"

struct ICoreWebView2Controller;
struct ICoreWebView2;
struct ICoreWebView2Environment;

#define WM_SHELL_READY (WM_USER + 110)
#define WM_SHELL_MESSAGE (WM_USER + 111)
#define WM_SHELL_HISTORY (WM_USER + 114)
#define WM_SHELL_FEEDBACK_RESULT (WM_USER + 115)
#define WM_SHELL_FEEDBACK_MY (WM_USER + 117)
#define WM_SHELL_FEEDBACK_ACTION (WM_USER + 116)
#define WM_SHELL_CALLER_INFO (WM_USER + 118)
#define WM_SHELL_AGENTS_RESULT (WM_USER + 119)
#define WM_SHELL_XFER_SLOT_RESULT (WM_USER + 120)
#define WM_SHELL_MISSED_RESULT (WM_USER + 121)
#define WM_SHELL_ALLDAY_RESULT (WM_USER + 122)
#define WM_SHELL_MISSED_ACTION (WM_USER + 123)

// MainShellDlg — النافذة الرئيسية الحديثة (WebView2 Shell).
// تستضيف web-shell/ المضمّنة (IDR_MAIN_SHELL_HTML) بملء العميل،
// وتترجم رسائل JS إلى أوامر PJSUA عبر CmainDlg، وتدفع أحداث
// التسجيل/المكالمات/الرسائل إلى الواجهة عبر ExecuteScript.
// عقد الرسائل موثّق في web-shell/BRIDGE.md.
class MainShellDlg : public CBaseDialog
{
public:
	MainShellDlg(CWnd* pParent = NULL);
	~MainShellDlg();

	enum { IDD = IDD_MAIN_SHELL };

	void Restore();
	void BringToFront();

	// دفع الأحداث من CmainDlg (تعمل على خيط الواجهة دائماً)
	void PushRegState(bool registered, const CString& message);
	void SetQuitVisible(bool visible);
	void PushIncomingCall(const CString& number, const CString& name, pjsua_call_id call_id, const CString& callKey = _T(""));
	void FetchCallerInfo(pjsua_call_id call_id, const CString& number);
	void SendIncomingInfo(pjsua_call_id call_id, const CString& json);
	void PushCallState(pjsua_call_id call_id, const CString& state, const CString& number, const CString& name);
	void PushCallOutcome(const CString& number, bool answered, bool localHangup);
	void PushMessage(const CString& from, const CString& text);
	void PushContacts();
	void PushAccount();
	void PushPinState(bool on);
	void PushUpdateState(int state, const CString& version, int percent, const CString& message);
	void FetchHistory();
	void FetchAvailableAgents();
	void FetchFeedbackQueue(int offset = 0);
	void FetchMissedTasks();
	void FetchAllDayOverride();
	void SetAllDayOverride(bool on);
	LRESULT OnShellAllDayOverrideResult(WPARAM wParam, LPARAM lParam);
	void FetchFeedbackMy();
	void PushSnapshot();
	void PushSoundDevices();

	bool IsWebViewReady() const { return m_webView != NULL && m_pageReady; }

protected:
	virtual void DoDataExchange(CDataExchange* pDX);
	virtual BOOL OnInitDialog();
	virtual void OnCancel() { ShowWindow(SW_HIDE); }
	virtual void OnOK() { ShowWindow(SW_HIDE); }
	virtual void TabFocusSet() {}
	virtual bool GotoTab(int i, CTabCtrl* tab = NULL) { return true; }
	afx_msg void OnSize(UINT nType, int cx, int cy);
	afx_msg void OnClose();
	afx_msg void OnSysCommand(UINT nID, LPARAM lParam);
	virtual void PostNcDestroy();
	afx_msg LRESULT OnShellReady(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellMessage(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellHistory(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellFeedbackResult(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellMissedResult(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellMissedAction(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellFeedbackMy(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellFeedbackAction(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellCallerInfo(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellAgents(WPARAM wParam, LPARAM lParam);
	afx_msg LRESULT OnShellXferSlot(WPARAM wParam, LPARAM lParam);
	afx_msg void OnTimer(UINT_PTR nIDEvent);
	DECLARE_MESSAGE_MAP()

public:
	void* m_controller;
	void* m_webView;
	void* m_env;
	int m_webInitAttempts;
	void RetryWebView();

private:
	bool m_pageReady;
	bool m_minPin;
	pjsua_call_id m_lastCallId;
	int m_feedbackOffset;
	CString m_lastNumber;
	CString m_lastName;
	CString m_callTag;
	// Task ids whose claim confirmation the shell is waiting for (the call
	// starts only when the server confirms). Cleared on the first completion.
	CString m_pendingFeedbackClaimId;
	CString m_pendingMissedClaimId;

	void InitWebView2();
	void ExecuteShellScript(const CString& js);
	void ProcessShellMessage(CString& message);
	pjsua_call_id ResolveCallId(int requested);
	void DoTransfer(pjsua_call_id id, const CString& target, bool skipTransform);

	static CString EscapeJs(const CString& input);
	static CString JsStringToCString(const Json::Value& value);
	static int JsInt(const Json::Value& value, int fallback);
};
