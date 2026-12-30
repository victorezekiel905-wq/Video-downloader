package com.swiftcipher.app

import android.os.Bundle
import android.view.inputmethod.EditorInfo
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import com.swiftcipher.app.databinding.ActivitySignInBinding
import kotlinx.coroutines.launch

/**
 * Create account / sign in with email + password. No email code: a new account goes straight
 * into the app. Can't be skipped: the app needs an account to download.
 */
class SignInActivity : AppCompatActivity() {
    private lateinit var b: ActivitySignInBinding
    private enum class Mode { SIGN_UP, SIGN_IN, RESET }
    private var mode = Mode.SIGN_UP

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        b = ActivitySignInBinding.inflate(layoutInflater)
        setContentView(b.root)
        ViewCompat.setOnApplyWindowInsetsListener(b.root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        // Back leaves the app instead of skipping sign-in.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { finishAffinity() }
        })

        b.modeToggle.addOnButtonCheckedListener { _, id, checked ->
            if (checked) setMode(if (id == R.id.tabSignIn) Mode.SIGN_IN else Mode.SIGN_UP)
        }
        b.forgotBtn.setOnClickListener {
            if (mode == Mode.RESET) { b.modeToggle.check(R.id.tabSignIn); setMode(Mode.SIGN_IN) } else setMode(Mode.RESET)
        }
        b.submitBtn.setOnClickListener { submit() }
        b.passwordInput.setOnEditorActionListener { _, id, _ ->
            if (id == EditorInfo.IME_ACTION_DONE) { submit(); true } else false
        }
        b.password2Input.setOnEditorActionListener { _, id, _ ->
            if (id == EditorInfo.IME_ACTION_DONE) { submit(); true } else false
        }
        setMode(Mode.SIGN_UP)

        if (!Config.configured) {
            showError("The Swift Cipher account server is not set up yet.")
            b.submitBtn.isEnabled = false
            return
        }
        // A phone whose free downloads were used opens on "Sign in" and says which email used them.
        // Another email can still be used here, but only with Premium.
        lifecycleScope.launch {
            val owner = Account.deviceOwner() ?: return@launch
            deviceOwner = owner
            b.modeToggle.check(R.id.tabSignIn)
            setMode(Mode.SIGN_IN)
            showError("This phone's free downloads were already used by $owner. Sign in with that email, or create a new account and subscribe.")
        }
    }

    private var deviceOwner: String? = null

    private fun setMode(m: Mode) {
        mode = m
        val signUp = m == Mode.SIGN_UP
        val reset = m == Mode.RESET
        b.title.text = when (m) {
            Mode.SIGN_UP -> "Create your Swift Cipher account"
            Mode.SIGN_IN -> "Sign in to Swift Cipher"
            Mode.RESET -> "Set a new password"
        }
        b.intro.text = when (m) {
            Mode.SIGN_UP -> deviceOwner?.let { "The free downloads on this phone were already used by $it. A new account here can download after subscribing." }
                ?: getString(R.string.signup_intro)
            Mode.SIGN_IN -> "Welcome back. Sign in with your email and password."
            Mode.RESET -> "Choose a new password. This works only on the phone where this account was first used."
        }
        b.modeToggle.isVisible = !reset
        b.passwordLayout.hint = when (m) {
            Mode.SIGN_UP -> "Password (at least 6 characters)"
            Mode.SIGN_IN -> "Password"
            Mode.RESET -> "New password (at least 6 characters)"
        }
        b.password2Layout.isVisible = signUp || reset
        b.passwordInput.imeOptions = if (signUp || reset) EditorInfo.IME_ACTION_NEXT else EditorInfo.IME_ACTION_DONE
        b.passwordInput.setText("")
        b.password2Input.setText("")
        b.submitBtn.text = when (m) {
            Mode.SIGN_UP -> "Create account"
            Mode.SIGN_IN -> "Sign in"
            Mode.RESET -> "Save password and sign in"
        }
        b.forgotBtn.isVisible = !signUp
        b.forgotBtn.text = if (reset) "Back to sign in" else "Forgot your password?"
        showError("")
    }

    private fun submit() {
        if (!b.submitBtn.isEnabled) return
        val email = b.emailInput.text?.toString().orEmpty()
        val password = b.passwordInput.text?.toString().orEmpty()
        if (mode != Mode.SIGN_IN && password != b.password2Input.text?.toString().orEmpty()) {
            showError("The two passwords are not the same. Please type them again.")
            return
        }
        showError("")
        b.submitBtn.isEnabled = false
        val m = mode
        lifecycleScope.launch {
            try {
                when (m) {
                    Mode.SIGN_UP -> Account.signUp(email, password)
                    Mode.SIGN_IN -> Account.signIn(email, password)
                    Mode.RESET -> Account.resetPassword(email, password)
                }
                // Signed in: straight to the app.
                setResult(RESULT_OK)
                finish()
            } catch (e: AccountException) {
                if (e.code == "email_taken") { b.modeToggle.check(R.id.tabSignIn); setMode(Mode.SIGN_IN) }
                showError(e.message)
            } finally {
                b.submitBtn.isEnabled = true
            }
        }
    }

    private fun showError(msg: String?) {
        b.error.text = msg.orEmpty()
        b.error.isVisible = !msg.isNullOrEmpty()
    }
}
