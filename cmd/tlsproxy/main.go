package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"log"
	"math/big"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"time"
)

func main() {
	listen := os.Getenv("LISTEN")
	if listen == "" {
		listen = ":8443"
	}
	backend := os.Getenv("BACKEND")
	if backend == "" {
		backend = "http://localhost:5230"
	}

	target, err := url.Parse(backend)
	if err != nil {
		log.Fatal("bad backend URL:", err)
	}

	cert, key := generateSelfSignedCert()

	certFile := "/tmp/flashmemo-tls.crt"
	keyFile := "/tmp/flashmemo-tls.key"
	os.WriteFile(certFile, cert, 0644)
	os.WriteFile(keyFile, key, 0600)

	pair, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		log.Fatal("load cert:", err)
	}

	tlsConfig := &tls.Config{
		Certificates: []tls.Certificate{pair},
	}

	server := &http.Server{
		Addr:      listen,
		TLSConfig: tlsConfig,
		Handler:   httputil.NewSingleHostReverseProxy(target),
	}

	log.Printf("TLS proxy: %s -> %s\n", listen, backend)
	log.Fatal(server.ListenAndServeTLS("", ""))
}

func generateSelfSignedCert() ([]byte, []byte) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		log.Fatal("rsa:", err)
	}

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: "FlashMemo"},
		NotBefore:    time.Now(),
		NotAfter:     time.Now().Add(365 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		log.Fatal("cert:", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(key),
	})

	return certPEM, keyPEM
}
