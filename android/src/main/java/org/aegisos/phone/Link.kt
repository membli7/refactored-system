package org.aegisos.phone

import android.content.Context
import android.security.keystore.*
import android.util.Base64
import java.net.URL
import java.security.*
import java.security.spec.ECGenParameterSpec
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

const val alias = "aegis-location"
val Context.prefs get() = getSharedPreferences("aegis", Context.MODE_PRIVATE)
fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
fun b64(data: ByteArray): String = Base64.encodeToString(data, Base64.NO_WRAP)

fun newKey(): Pair<String, Boolean> {
    val generator = KeyPairGenerator.getInstance("EC", "AndroidKeyStore")
    generator.initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256).build())
    val pair = generator.generateKeyPair()
    val info = KeyFactory.getInstance("EC", "AndroidKeyStore").getKeySpec(pair.private, KeyInfo::class.java)
    return b64(pair.public.encoded) to info.isInsideSecureHardware
}

// Convert P-256 DER integers into WebCrypto's fixed-width r || s format.
fun signature(message: ByteArray): String {
    val der = Signature.getInstance("SHA256withECDSA").run {
        initSign(keys().getKey(alias, null) as PrivateKey)
        update(message)
        sign()
    }
    val result = ByteArray(64)
    var i = 2
    for (end in listOf(32, 64)) {
        check(der[i++].toInt() == 2)
        val size = der[i++].toInt()
        val length = minOf(size, 32)
        der.copyInto(result, end-length, i+size-length, i+size)
        i += size
    }
    return b64(result)
}

class Rejected(val status: Int): Exception("Request rejected ($status)")
fun post(origin: String, path: String, body: String): JSONObject {
    require(Regex("https://[a-z0-9-]+[.][a-z0-9-]+[.]workers[.]dev").matches(origin))
    val connection = URL(origin+path).openConnection() as HttpsURLConnection
    try {
        connection.instanceFollowRedirects = false
        connection.requestMethod = "POST"
        connection.connectTimeout = 12000
        connection.readTimeout = 12000
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        if (path != "/preview") connection.setRequestProperty("X-Signature", signature("$path\n$body".toByteArray()))
        connection.outputStream.use { it.write(body.toByteArray()) }
        if (connection.responseCode != 200) throw Rejected(connection.responseCode)
        return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
    } finally { connection.disconnect() }
}
