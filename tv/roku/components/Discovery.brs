' One short broadcast from a background Task. Never probe individual hosts.
function nearbyServers() as object
    found = []
    socket = createObject("roDatagramSocket")
    if socket = invalid then return found
    port = createObject("roMessagePort")
    address = createObject("roSocketAddress")
    socket.setMessagePort(port)
    if address.setAddress("255.255.255.255:8733") and socket.setBroadcast(true)
        socket.setSendToAddress(address)
        socket.notifyReadable(true)
        query = "TruongFlix/1 discover"
        if socket.sendStr(query) = len(query) then listenForServers(socket,port,found)
    end if
    socket.close()
    return found
end function

sub listenForServers(socket as object, port as object, found as object)
    elapsed = createObject("roTimespan")
    count = 0
    seen = {}
    while elapsed.totalMilliseconds() < 1700
        event = wait(170,port)
        if type(event) = "roSocketEvent"
            while socket.isReadable()
                count += 1
                if count > 48 or found.count() >= 12 then return
                body = socket.receiveStr(1025)
                peer = socket.getReceivedFromAddress()
                if peer <> invalid and len(body) <= 1024 and left(body,1) = "{"
                    sender = peer.getAddress().tokenize(":")[0]
                    if privatePeer(sender)
                        info = parseJson(body)
                        if validServerInfo(info)
                            ' Neither an address nor a URL in an announcement is trusted.
                            host = "http://" + sender + ":" + info.port.toStr()
                            if not seen.doesExist(host)
                                found.push({host:host,id:info.id,name:info.name.trim()})
                                seen[host] = true
                            end if
                        end if
                    end if
                end if
            end while
        end if
    end while
end sub

function privatePeer(sender as dynamic) as boolean
    if getInterface(sender,"ifString") = invalid or not ipv4Host(sender) then return false
    ip = sender.tokenize(".")
    return ip[0] = "10" or (ip[0] = "172" and val(ip[1]) >= 16 and val(ip[1]) <= 31) or (ip[0] = "192" and ip[1] = "168")
end function
