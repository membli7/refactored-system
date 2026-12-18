package org.aegisos.phone

import android.app.*
import android.content.Intent
import android.location.*
import android.net.*
import android.os.*
import org.json.JSONObject

class Reporter : Service(), LocationListener {
    companion object { @Volatile var active = false }
    private val thread = HandlerThread("AegisReports")
    private lateinit var worker: Handler
    private lateinit var manager: LocationManager
    @Volatile private var stopped = false
    private var previous = -30000L
    private var sharingStarted = Long.MAX_VALUE
    private lateinit var id: String
    private val retry = object : Runnable {
        override fun run() {
            flush()
            if (!stopped) worker.postDelayed(this, 30000)
        }
    }
    override fun onBind(intent: Intent?) = null
    override fun onCreate() {
        super.onCreate()
        id = prefs.getString("device", "")!!
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel("tracking","Location sharing",NotificationManager.IMPORTANCE_DEFAULT))
        if (id.isEmpty() || prefs.getString("url", "") != BuildConfig.WORKER_ORIGIN ||
            !notifications.areNotificationsEnabled() ||
            notifications.getNotificationChannel("tracking").importance == NotificationManager.IMPORTANCE_NONE) {
            stopSelf()
            return
        }
        val open = PendingIntent.getActivity(this,0,Intent(this,MainActivity::class.java),PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this,1,Intent(this,Reporter::class.java).setAction("stop"),PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(this,"tracking")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation).setOngoing(true).setContentIntent(open)
            .setContentTitle("AegisOS is sharing location").setContentText(prefs.getString("owner",""))
            .addAction(Notification.Action.Builder(null,"Stop",stop).build()).build()
        try {
            startForeground(7, notification)
            sharingStarted = SystemClock.elapsedRealtimeNanos()
            manager = getSystemService(LocationManager::class.java)
            thread.start()
            worker = Handler(thread.looper)
            active = true
            prefs.edit().putString("note","Waiting for a fix. Check Location is enabled.").apply()
            for (provider in listOf("gps","network")) {
                if (provider in manager.allProviders)
                    manager.requestLocationUpdates(provider,30000L,0f,this,thread.looper)
            }
            worker.post(retry)
        } catch (e: SecurityException) { stopSelf() }
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") stopSelf()
        return START_NOT_STICKY
    }
    override fun onDestroy() {
        stopped = true
        if (::manager.isInitialized) manager.removeUpdates(this)
        thread.quit()
        active = false
        super.onDestroy()
    }
    override fun onProviderDisabled(provider: String) {}
    override fun onProviderEnabled(provider: String) {}
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    override fun onLocationChanged(location: Location) {
        // A provider may initially deliver a cached position from before consent.
        if (location.elapsedRealtimeNanos <= sharingStarted) return
        if (stopped || !location.hasAccuracy() || location.elapsedRealtimeNanos/1000000-previous < 30000) return
        val tail = prefs.getLong("tail",0)
        if (tail - prefs.getLong("head",0) >= 500) {
            prefs.edit().putString("note","500 queued. Capture paused until connected.").apply()
            return
        }
        previous = location.elapsedRealtimeNanos/1000000
        val cm = getSystemService(ConnectivityManager::class.java)
        val net = cm.getNetworkCapabilities(cm.activeNetwork)
        val network = when {
            net == null -> "offline"
            net.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
            net.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            else -> "other"
        }
        val battery = getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val body = JSONObject().put("device",id).put("seq",tail+1).put("at",location.time/1000.0)
            .put("lat",location.latitude).put("lon",location.longitude).put("accuracy",location.accuracy.toDouble())
            .put("network",network).put("battery",battery.takeIf { it in 0..100 } ?: JSONObject.NULL)
            .put("source",location.provider).toString()
        if (prefs.edit().putLong("tail",tail+1).putString("fix"+(tail+1),body).commit()) flush()
    }
    private fun flush() {
        repeat(8) {
            if (stopped || id != prefs.getString("device","")) return
            val seq = prefs.getLong("head",0)+1
            val body = prefs.getString("fix$seq",null) ?: return
            try {
                val response = post(prefs.getString("url","")!!, "/fix", body)
                if (stopped || id != prefs.getString("device","")) return
                check(response.getLong("seq") == seq)
                prefs.edit().remove("fix$seq").putLong("head",seq).putLong("sync",System.currentTimeMillis())
                    .putString("note","Queued: "+(prefs.getLong("tail",0)-seq)).commit()
            } catch (e: Exception) {
                if (stopped) return
                if (e is Rejected && e.status in listOf(400,401,403,409)) {
                    prefs.edit().putString("note","Report refused. Check clock and pairing.").apply()
                    stopSelf()
                } else prefs.edit().putString("note","Retrying. Queued: "+(prefs.getLong("tail",0)-seq+1)).apply()
                return
            }
        }
    }
}
