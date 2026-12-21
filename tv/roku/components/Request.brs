sub init()
    m.top.functionName = "runRequest"
end sub

sub runRequest()
    http = CreateObject("roUrlTransfer")
    port = CreateObject("roMessagePort")
    http.SetMessagePort(port)
    http.SetCertificatesFile("common:/certs/ca-bundle.crt")
    http.InitClientCertificates()
    http.SetUrl(m.top.url)
    http.AddHeader("X-TF-Token", m.top.token)
    http.AddHeader("User-Agent", "TruongFlix Roku")
    http.AddHeader("Content-Type", "application/json")
    http.RetainBodyOnError(true)
    if m.top.body <> ""
        started = http.AsyncPostFromString(m.top.body)
    else
        started = http.AsyncGetToString()
    end if
    if started
        event = wait(35000, port)
        if type(event) = "roUrlEvent"
            if event.GetResponseCode() = 200
                m.top.reply = {ok: true, data: ParseJson(event.GetString()), route: m.top.route}
                return
            end if
        end if
    end if
    http.AsyncCancel()
    m.top.reply = {ok: false, route: m.top.route}
end sub
