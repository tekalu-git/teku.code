package sh.tekucode.mobile;

import android.util.Base64;

import org.json.JSONObject;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPrivateKeySpec;
import java.security.spec.ECPublicKeySpec;
import java.util.UUID;

/**
 * JOSE helpers: base64url, ES256 over P-256, and the DPoP proof (RFC 9449).
 *
 * Android's {@code SHA256withECDSA} emits DER signatures; JWS wants the raw
 * fixed-width r||s form, so {@link #derToJose} rewrites it before encoding.
 */
public final class Jose {
    private Jose() {}

    public static String b64url(byte[] data) {
        return Base64.encodeToString(data, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    public static String b64url(String text) {
        return b64url(text.getBytes(StandardCharsets.UTF_8));
    }

    public static byte[] b64urlDecode(String value) {
        return Base64.decode(value, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    public static KeyPair generateKey() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    private static ECParameterSpec params() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return ((ECPrivateKey) generator.generateKeyPair().getPrivate()).getParams();
    }

    /** Rebuild a private key from a stored JWK (`d`, `x`, `y`). */
    public static PrivateKey privateFromJwk(String d, String x, String y) throws Exception {
        BigInteger s = new BigInteger(1, b64urlDecode(d));
        ECPoint point = new ECPoint(new BigInteger(1, b64urlDecode(x)), new BigInteger(1, b64urlDecode(y)));
        // A private key needs the full parameter block; derive it from a fresh
        // local key so the curve constants are the platform's own.
        return KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(s, params()));
    }

    public static String d(PrivateKey key) {
        return b64url(unsigned(((ECPrivateKey) key).getS()));
    }

    public static String x(KeyPair pair) {
        return b64url(unsigned(((ECPublicKey) pair.getPublic()).getW().getAffineX()));
    }

    public static String y(KeyPair pair) {
        return b64url(unsigned(((ECPublicKey) pair.getPublic()).getW().getAffineY()));
    }

    /** A public key from a stored JWK, for verification only. */
    public static java.security.PublicKey publicFromJwk(String x, String y) throws Exception {
        ECPoint point = new ECPoint(new BigInteger(1, b64urlDecode(x)), new BigInteger(1, b64urlDecode(y)));
        return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(point, params()));
    }

    private static byte[] unsigned(BigInteger value) {
        byte[] raw = value.toByteArray();
        if (raw.length == 32) return raw;
        byte[] out = new byte[32];
        if (raw.length > 32) {
            System.arraycopy(raw, raw.length - 32, out, 0, 32);
        } else {
            System.arraycopy(raw, 0, out, 32 - raw.length, raw.length);
        }
        return out;
    }

    public static byte[] derToJose(byte[] der) {
        int offset = 2;
        if ((der[1] & 0x80) != 0) offset += der[1] & 0x7f;
        int rLength = der[offset + 1];
        int rStart = offset + 2;
        int sLength = der[rStart + rLength + 1];
        int sStart = rStart + rLength + 2;

        int rOffset = rStart;
        int rLen = rLength;
        while (rLen > 32 && der[rOffset] == 0) {
            rOffset++;
            rLen--;
        }
        int sOffset = sStart;
        int sLen = sLength;
        while (sLen > 32 && der[sOffset] == 0) {
            sOffset++;
            sLen--;
        }

        byte[] out = new byte[64];
        System.arraycopy(der, rOffset, out, 32 - rLen, rLen);
        System.arraycopy(der, sOffset, out, 64 - sLen, sLen);
        return out;
    }

    public static String sign(PrivateKey key, String signingInput) throws Exception {
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(key);
        signer.update(signingInput.getBytes(StandardCharsets.UTF_8));
        return b64url(derToJose(signer.sign()));
    }

    /** `htu`: origin plus path, query and fragment stripped. */
    public static String htu(String url) {
        try {
            java.net.URI uri = java.net.URI.create(url);
            String port = uri.getPort() == -1 ? "" : ":" + uri.getPort();
            String path = uri.getPath() == null ? "" : uri.getPath();
            return uri.getScheme() + "://" + uri.getHost() + port + path;
        } catch (Exception error) {
            return url;
        }
    }

    /** A DPoP proof for one request; binds `ath` when the call is authenticated. */
    public static String proof(PrivateKey key, String x, String y, String method, String url, String accessToken)
            throws Exception {
        JSONObject header = new JSONObject();
        header.put("typ", "dpop+jwt");
        header.put("alg", "ES256");
        JSONObject jwk = new JSONObject();
        jwk.put("kty", "EC");
        jwk.put("crv", "P-256");
        jwk.put("x", x);
        jwk.put("y", y);
        header.put("jwk", jwk);

        JSONObject claims = new JSONObject();
        claims.put("htm", method.toUpperCase());
        claims.put("htu", htu(url));
        claims.put("iat", System.currentTimeMillis() / 1000L);
        claims.put("jti", UUID.randomUUID().toString());
        if (accessToken != null && !accessToken.isEmpty()) {
            claims.put("ath", sha256b64(accessToken));
        }

        String signingInput = b64url(header.toString()) + "." + b64url(claims.toString());
        return signingInput + "." + sign(key, signingInput);
    }

    public static String sha256b64(String input) {
        try {
            return b64url(MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }
}
