package org.aegisos.phone

import android.Manifest.permission.*
import android.app.*
import android.content.*
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.os.*
import android.view.View
import android.widget.*
import com.google.zxing.integration.android.IntentIntegrator
import org.json.JSONObject

class MainActivity : Activity() {
    private lateinit var panel: LinearLayout
    private lateinit var status: TextView
    private val handler = Handler(Looper.getMainLooper())
    private val update = object : Runnable {
        override fun run() {
            val sync = prefs.getLong("sync", 0)
            status.text = (if (Reporter.active) "Sharing on" else "Sharing off") +
                "\nLast sync " + (if (sync == 0L) "never" else java.util.Date(sync).toString()) +
                "\n" + prefs.getString("note", "")
            handler.postDelayed(this, 2000)
        }
    }
    private fun label(value: String, size: Float = 17f) = TextView(this).also {
        it.text = value
        it.textSize = size
        it.setPadding(0,20,0,20)
        panel.addView(it)
    }
    private fun button(title: String, action: () -> Unit) {
        panel.addView(Button(this).apply { text = title; setOnClickListener { action() } })
    }
    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(45,105,45,110)
        }
        setContentView(ScrollView(this).apply { addView(panel) })
        render()
    }
    override fun onResume() { super.onResume(); update.run() }
    override fun onPause() { handler.removeCallbacks(update); super.onPause() }
    private fun render() {
        panel.removeAllViews()
        label("AegisOS", 32f)
        status = label("")
        if (!prefs.contains("device")) {
            label("Scan the code on your own AegisOS dashboard. Verify the server address and account before pairing.")
            button("Scan dashboard QR") {
                IntentIntegrator(this).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                    .setBeepEnabled(false).setOrientationLocked(false).initiateScan()
            }
            return
        }
        label("Paired with " + prefs.getString("owner", "") +
            "\n" + prefs.getString("url", "") + "\nHardware-backed key: " + prefs.getBoolean("hardware", false))
        label("Pairing ID\n" + prefs.getString("device", ""), 14f)
        label("After a managed reset, have your administrator verify this ID before you start sharing.", 14f)
        label("While sharing, send location, accuracy, time, battery and connection type to this owner. Offline fixes upload when connected. Mobile data may apply.")
        if (prefs.getString("url", "") != BuildConfig.WORKER_ORIGIN) {
            label("Sharing blocked. Forget this pairing and pair again at " + BuildConfig.WORKER_ORIGIN)
        } else button("Start sharing") {
            val permissions = mutableListOf(ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION)
            if (Build.VERSION.SDK_INT >= 33) permissions.add(POST_NOTIFICATIONS)
            if (allowed()) start() else requestPermissions(permissions.toTypedArray(), 1)
        }
        button("Stop sharing") { stopService(Intent(this, Reporter::class.java)) }
        button("Forget this account") {
            if (Reporter.active) { message("Stop sharing first"); return@button }
            AlertDialog.Builder(this).setMessage("Delete this key and unsent fixes? Unlink on the dashboard to erase uploaded history.")
                .setPositiveButton("Forget") { _, _ ->
                    keys().deleteEntry(alias)
                    prefs.edit().clear().commit()
                    render()
                }.setNegativeButton("Cancel", null).show()
        }
    }
    private fun allowed() = checkSelfPermission(ACCESS_COARSE_LOCATION) == PERMISSION_GRANTED &&
        (Build.VERSION.SDK_INT < 33 || checkSelfPermission(POST_NOTIFICATIONS) == PERMISSION_GRANTED)
    private fun start() {
        if (allowed() && getSystemService(NotificationManager::class.java).areNotificationsEnabled())
            startForegroundService(Intent(this, Reporter::class.java))
        else message("Allow location and notifications first")
    }
    override fun onRequestPermissionsResult(code: Int, names: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, names, results)
        if (code == 1) start()
    }
    private fun message(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    private fun task(work: () -> Unit) {
        panel.visibility = View.INVISIBLE
        Thread {
            try { work() }
            catch (e: Exception) { runOnUiThread { message("Check connection and scan a fresh AegisOS code") } }
            finally { runOnUiThread { panel.visibility = View.VISIBLE } }
        }.start()
    }
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        super.onActivityResult(request, result, data)
        val scan = IntentIntegrator.parseActivityResult(request, result, data)?.contents ?: return
        if (prefs.contains("device")) return
        task {
            val qr = JSONObject(scan)
            val url = qr.getString("url")
            if (url != BuildConfig.WORKER_ORIGIN) {
                runOnUiThread { message("Wrong dashboard. Use " + BuildConfig.WORKER_ORIGIN) }
                return@task
            }
            val code = qr.getString("code")
            val owner = post(url, "/preview", JSONObject().put("code", code).toString()).getString("owner")
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                AlertDialog.Builder(this).setTitle("Pair with this owner?").setMessage("$url\n$owner\nSharing will remain off.")
                    .setNegativeButton("Cancel", null).setPositiveButton("Pair") { _, _ -> task {
                        val (key, hardware) = newKey()
                        val body = JSONObject().put("code",code).put("key",key).put("owner",owner).put("model",Build.MODEL)
                        val id = post(url, "/pair", body.toString()).getString("device")
                        check(prefs.edit().putString("device",id).putString("owner",owner).putString("url",url)
                            .putBoolean("hardware",hardware).commit())
                        runOnUiThread { render() }
                    } }.show()
            }
        }
    }
}
