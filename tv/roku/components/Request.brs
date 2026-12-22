sub init()
    m.top.functionName = "runRequest"
end sub

sub runRequest()
    route = m.top.route
    if route = "server"
        section = createObject("roRegistrySection", "TruongFlix")
        m.top.reply = { route: route, ok: true, data: section.read("host") }
        return
    end if
    http = createObject("roUrlTransfer")
    port = createObject("roMessagePort")
    http.setMessagePort(port)
    http.setCertificatesFile("common:/certs/ca-bundle.crt")
    http.initClientCertificates()
    http.setUrl(m.top.host + "/api/" + route + m.top.query)
    if m.top.token <> "" then http.addHeader("X-TF-Token", m.top.token)
    http.addHeader("User-Agent", "TruongFlix Roku")
    http.addHeader("Content-Type", "application/json")
    http.retainBodyOnError(true)
    if m.top.body <> ""
        started = http.asyncPostFromString(m.top.body)
    else
        started = http.asyncGetToString()
    end if
    status = 0
    if started
        timeout = 35000
        if route = "progress" or route = "stop" then timeout = 8000
        event = wait(timeout, port)
        if type(event) = "roUrlEvent"
            status = event.getResponseCode()
            if status = 200
                data = parseJson(event.getString())
                if data <> invalid
                    ' Only remember a verified address, never the PIN, code or access tokens.
                    if route = "login"
                        section = createObject("roRegistrySection", "TruongFlix")
                        section.write("host", m.top.host)
                        section.flush()
                    end if
                    m.top.reply = {ok: true, data: data, route: route}
                    return
                end if
            end if
        end if
    end if
    http.asyncCancel()
    m.top.reply = {ok: false, route: route, status: status}
end sub
